import { randomUUID } from 'node:crypto'
import { mkdtemp, writeFile, unlink, rmdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { allowedAgentModel, buildInlineMarker, buildRoleMarker, record } from './agent-roles.ts'
import type { createRolesStore } from './agent-roles-store.ts'
import { evaluateDispatchPolicy, readOrchContext, type OrchContextDeps } from './orch-context.ts'
import { sessionAddress, sessionKey } from './orca-db.ts'
import { parseSubagentStart, isDispatchId } from './orchestration-input.ts'
import { toSubagentTask, type OrchestrationFacts } from './orchestration-facts.ts'
import type { AgentRoleProfile, ReviewScope, RolesSnapshot, SubagentStartInput, SubagentStartResult, SubagentTaskRow, WorkspaceSummary } from './protocol.ts'
import { buildReviewSpec } from './review-agents.ts'
import { makeRoundToken, canonicalFsPath } from './review-cli.ts'
import { captureWorkspaceSnapshot } from './review-readonly-guard.ts'
import { findWorktree, loadWorktreePs, type RunCliJson } from './worktree-lineage.ts'
import { dispatchPolicyText } from './ui-copy.ts'

export async function withSpecFile<T>(name: string, body: string, run: (file: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'orca-pt-'))
  const file = path.join(dir, name)
  try {
    await writeFile(file, body, { mode: 0o600, flag: 'wx' })
    return await run(file)
  } finally { await unlink(file).catch(() => undefined); await rmdir(dir).catch(() => undefined) }
}
export function buildInlineBrief(role: AgentRoleProfile, task = ''): string {
  return [buildInlineMarker(role.id, randomUUID()), '由当前会话执行。卡住时回到规划态。',
    '禁止调用 invoke_subagent、run_workflow、orca orchestration worker-start 和 agent-helper start。只读子代理上限为 0。',
    ...(role.inlineBrief ?? []), task,
    '门禁1：目标入口生效核验+读截图自检',
    '门禁2：按 codex-review 触发条件审 diff 并行收口测试',
    '门禁3：简体中文与本喵人设检查'].filter(Boolean).join('\n')
}
export function buildSubagentSpec(role: AgentRoleProfile, task: string, options: { reason?: string; workspacePath?: string; branch?: string; focus?: string; token?: string; scope?: ReviewScope } = {}): string {
  const marker = buildRoleMarker(role.id, role.mode, options.reason ? 'force-parallel' : undefined)
  const intro = options.reason ? [marker, '并行理由：' + options.reason.trim()] : [marker]
  return [...intro, ...(role.brief ?? []), ...(role.mode === 'implement'
    ? ['禁止合并或推送。', ...(!role.nested?.allow ? ['不得调用 worker-start 或 agent-helper start。需要拆分时在 worker_done 中提出。'] : []), '', task]
    : [buildReviewSpec({ scope: options.scope ?? (role.mode === 'plan-review' ? 'plan' : 'diff'), workspacePath: options.workspacePath ?? '', branch: options.branch ?? '', focusNote: [task, options.focus].filter(Boolean).join('\n'), roundToken: options.token || makeRoundToken(1) })]
  )].join('\n')
}
export function resolveAgentLaunch(role: AgentRoleProfile, aliases: RolesSnapshot['aliases'], input: Partial<SubagentStartInput>) {
  const alias = input.aliasName && Object.hasOwn(aliases, input.aliasName) ? aliases[input.aliasName] : undefined
  if (input.aliasName && !alias) throw new Error('未找到启动别名')
  const template = alias ?? role
  const agent = input.agent ?? template.agent
  const model = input.model?.trim() ?? (agent === template.agent ? template.model : '')
  const effort = input.effort ?? (agent === template.agent && model ? template.effort ?? (agent === role.agent ? role.effort : '') : '')
  if (!allowedAgentModel(agent, model)) throw new Error('Antigravity 只允许原生模型标识')
  if (effort && !model) throw new Error('指定思考强度时必须指定模型')
  return { agent, model, effort }
}
export function launchArgs(profile: ReturnType<typeof resolveAgentLaunch>, input: SubagentStartInput, role: AgentRoleProfile): string[] {
  const target = input.worktree ?? role.worktree ?? (role.mode === 'implement' ? 'new-child' : 'current')
  const mode = typeof target === 'object' ? 'id:' + target.worktreeId : target
  const args = ['orchestration', 'worker-start', '--environment', 'local', '--agent', profile.agent, '--worktree', mode]
  if (profile.model) args.push('--model', profile.model)
  if (profile.effort) args.push('--effort', profile.effort)
  if (role.keepOpen) args.push('--keep-open')
  if (target === 'new-child' || target === 'new-top-level') {
    const name = input.name || (role.namePrefix ? role.namePrefix + '-' + randomUUID().slice(0, 7) : '')
    if (name) args.push('--name', name)
    const branch = input.baseBranch || role.baseBranch
    if (branch) args.push('--base-branch', branch)
    if (input.displayName) args.push('--display-name', input.displayName)
    if (role.setup) args.push('--setup', role.setup)
  } else if (input.name || input.baseBranch || input.displayName) throw new Error('工作树名称、显示名称和基线仅适用于新建工作树')
  return args
}
interface LauncherDeps {
  roles: ReturnType<typeof createRolesStore>
  runCliJson: RunCliJson
  getFacts: () => OrchestrationFacts
  getWorkspace: () => Promise<WorkspaceSummary>
  getActiveSessionId?: () => string
  orchDeps?: OrchContextDeps
}
export function createSubagentLauncher(deps: LauncherDeps) {
  const inFlightKeys = new Set<string>()
  return async function startSubagent(raw: unknown): Promise<SubagentStartResult> {
    const input = parseSubagentStart(raw)
    if (!input) return { ok: false, code: 'invalid', error: '派发参数无效' }
    const roles = deps.roles.read()
    if (roles.error) return { ok: false, code: roles.code, error: roles.error }
    const role = Object.hasOwn(roles.roles, input.roleId) ? roles.roles[input.roleId] : undefined
    if (!role) return { ok: false, code: 'invalid', field: 'roleId', error: '角色不存在' }
    const worktree = input.worktree ?? role.worktree ?? (role.mode === 'implement' ? 'new-child' : 'current')
    const inflightKey = !input.dryRun ? [role.id, typeof worktree === 'object' ? worktree.worktreeId : worktree, input.name ?? '', input.task.trim()].join('\0') : ''
    if (inflightKey && inFlightKeys.has(inflightKey)) return { ok: false, code: 'launch_in_progress', error: '相同子代理派发正在进行中，请等待完成' }
    if (inflightKey) inFlightKeys.add(inflightKey)
    try {
      const current = await deps.getWorkspace()
      const profile = resolveAgentLaunch(role, roles.aliases, input)
      const env = deps.orchDeps?.env ?? process.env
      const supplied = deps.getActiveSessionId?.() || input.callerSessionId
      const orch = readOrchContext({ callerSessionId: env.ORCA_AGENT_SESSION_ID || supplied, workspaceId: current.workspaceId, workspacePath: current.path }, deps.orchDeps)
      const policy = evaluateDispatchPolicy(role, profile.agent, profile.model, orch, { ...input, costGuard: roles.costGuard })
      if (!policy.ok) return { ok: false, code: policy.code, error: dispatchPolicyText(policy.code), orch,
        ...(policy.code.startsWith('orch_') ? { inlineBrief: buildInlineBrief(role, input.task) } : {}) }
      if (role.mode !== 'implement' && (worktree === 'new-child' || worktree === 'new-top-level')) return { ok: false, code: 'invalid', error: '审查角色需要已有工作树' }
      const args = launchArgs(profile, input, role)
      if (orch.callerSessionId) args.push('--from', sessionAddress(orch.callerSessionId))
      if (input.dryRun) return { ok: true, orch, warnings: policy.warnings, cliArgs: args }
      const ps = await loadWorktreePs(deps.runCliJson)
      const chosen = typeof worktree === 'object' ? findWorktree(ps, worktree.worktreeId) : undefined
      if (typeof worktree === 'object' && !chosen) throw new Error('目标工作树不存在')
      const coordinator = (orch.callerSessionId ? ps.find(row => row.sessionIds.includes(orch.callerSessionId ?? '')) : undefined) ??
        (current.workspaceId ? findWorktree(ps, current.workspaceId) : undefined) ??
        (current.path ? ps.find(row => canonicalFsPath(row.path) === canonicalFsPath(current.path)) : undefined)
      if ((worktree === 'new-child' || worktree === 'new-top-level' || worktree === 'current') && !coordinator) throw new Error('无法核实协调者工作树')
      if ((worktree === 'new-child' || worktree === 'new-top-level') && coordinator?.repoId) args.push('--repo', 'id:' + coordinator.repoId)
      if (worktree === 'current' && coordinator) args[args.indexOf('--worktree') + 1] = 'id:' + coordinator.worktreeId
      const target = chosen ?? coordinator
      const baseline = role.mode !== 'implement' && target ? await captureWorkspaceSnapshot(target.path) : undefined
      if (role.mode !== 'implement' && !baseline) throw new Error('无法记录审查基线')
      const spec = buildSubagentSpec(role, input.task, { reason: input.forceParallel ? input.reason : undefined, workspacePath: target?.path, branch: target?.branch })
      const receipt = await withSpecFile('task.md', spec, file => deps.runCliJson([...args, '--spec-file', file, '--json']))
      const result = record(receipt.result)
      const dispatchId = result?.dispatchId, taskId = result?.taskId, runId = result?.runId
      const workspace = record(result?.workspace)
      const terminal = record(result?.terminal)
      const worktreeId = workspace?.worktreeId ?? workspace?.id ?? result?.worktreeId ?? (typeof result?.workspace === 'string' ? result.workspace : undefined)
      const rawSession = terminal?.orcaSessionId ?? terminal?.sessionId ?? result?.orcaSessionId ?? result?.sessionId
      const sessionId = typeof rawSession === 'string' ? sessionKey(rawSession) : undefined
      const terminalHandle = typeof result?.terminal === 'string' ? result.terminal : typeof terminal?.handle === 'string' ? terminal.handle : undefined
      if (receipt.ok !== true || !isDispatchId(dispatchId) || typeof taskId !== 'string' || !taskId || typeof runId !== 'string' || !runId ||
          !['ready', 'turn_not_observed', 'turn-not-observed'].includes(String(result?.state ?? result?.status))) throw Object.assign(new Error('Orca 未确认派发成功，请核对派发回执'), { code: 'launch_unconfirmed' })
      const fact = deps.getFacts().byDispatchId.get(dispatchId)
      const resolvedId = typeof worktreeId === 'string' ? worktreeId : fact?.worktreeId
      const row: SubagentTaskRow = {
        ...(fact ? toSubagentTask(fact) : { dispatchId, taskId, runId, title: typeof result?.taskTitle === 'string' ? result.taskTitle : input.task.trim().split('\n')[0].slice(0, 120), state: 'working', rawStatus: 'ready', hasOpenQuestion: false, startedAt: Date.now(), updatedAt: Date.now() }),
        roleId: role.id, roleMode: role.mode, roleLabel: role.label, roleShort: role.short, ...profile,
        worktreeId: resolvedId, worktreeMode: typeof worktree === 'object' ? 'existing' : worktree,
        sessionId: fact?.sessionId ?? sessionId, terminalHandle: fact?.terminalHandle ?? terminalHandle, coordinatorWorktreeId: coordinator?.worktreeId
      }
      const targetFact = chosen && role.mode !== 'implement' ? [...deps.getFacts().byDispatchId.values()].find(item => item.worktreeId === chosen.worktreeId && item.roleMode === 'implement') : undefined
      const warnings = targetFact ? policy.warnings.filter(item => item !== 'same_model_review') : [...policy.warnings]
      if (targetFact && targetFact.agent === row.agent && row.model && targetFact.model === row.model) warnings.push('same_model_review')
      if (worktree === 'new-child') {
        const updated = await loadWorktreePs(deps.runCliJson, { fresh: true }).catch(() => [])
        const child = resolvedId ? findWorktree(updated, resolvedId) : undefined
        row.parentWorktreeId = child?.parentWorktreeId
        row.worktreeLabel = child?.displayName ?? row.worktreeLabel
        if (!child || child.parentWorktreeId !== coordinator?.worktreeId) warnings.push('parent_worktree_unconfirmed')
      } else if (target && (chosen || worktree === 'current') && resolvedId !== target.worktreeId) warnings.push('target_worktree_unconfirmed')
      const remembered = deps.roles.recordRecentDispatch(current.path ? canonicalFsPath(current.path) : current.workspaceId || row.worktreeId || 'default', role.id, {
        dispatchId, agent: row.agent, model: row.model ?? '', updatedAt: Date.now(),
        ...(row.worktreeId ? { worktreeId: row.worktreeId } : {}), ...(row.sessionId ? { sessionId: row.sessionId } : {})
      })
      if (!remembered.ok) warnings.push('recent_dispatch_unavailable')
      return { ok: true, task: row, warnings, orch, cliArgs: args, ...(baseline ? { reviewBaseline: baseline } : {}) }
    } catch (error) {
      const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'invalid'
      return { ok: false, code, error: error instanceof Error ? error.message : String(error) }
    } finally {
      if (inflightKey) inFlightKeys.delete(inflightKey)
    }
  }
}
