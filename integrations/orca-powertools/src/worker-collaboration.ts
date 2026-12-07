import type { PluginRequests } from 'orca'
import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import type { createAgentLiveService } from './agent-live.ts'
import type { createRolesStore } from './agent-roles-store.ts'
import { record } from './agent-roles.ts'
import { fireAndForget } from './fire-and-forget.ts'
import { toStrictJson } from './json-safe.ts'
import { parseAdopt, parseCleanupExecute, parseCleanupPlan, parseRolesUpdate, parseSubagentAction, parseSubagentStart } from './orchestration-input.ts'
import type { OrchestrationFacts } from './orchestration-facts.ts'
import { createSubagentActions } from './subagent-actions.ts'
import { createSubagentCleanup } from './subagent-cleanup.ts'
import { createSubagentLauncher } from './subagent-launch.ts'
import { adoptWorktrees, buildWorktreeTree, findAdoptCandidates, loadWorktreePs, type RunCliJson } from './worktree-lineage.ts'
import { parseAgentFocusInput, parseAgentReadDetailInput, parseAgentSendMessageInput } from './worker-prefs.ts'
import type { CollaborationOp } from './collaboration-rpc-ops.ts'

interface Deps {
  live: ReturnType<typeof createAgentLiveService>
  roles: ReturnType<typeof createRolesStore>
  run: RunCliJson
  getFacts: () => OrchestrationFacts
  action: ReturnType<typeof createSubagentActions>
  cleanup: ReturnType<typeof createSubagentCleanup>
  start: ReturnType<typeof createSubagentLauncher>
  refresh: () => Promise<unknown>
}
export function createWorkerCollaboration(deps: Omit<Deps, 'start' | 'action' | 'cleanup'> & {
  getWorkspace: Parameters<typeof createSubagentLauncher>[0]['getWorkspace']
  getActiveSessionId: () => string
  startReview: Parameters<typeof createSubagentActions>[0]['startReview']
  getReviews: Parameters<typeof createSubagentActions>[0]['getReviews']
}): CollaborationHandlers {
  const runCliJson = deps.run
  return createCollaborationHandlers({ ...deps,
    start: createSubagentLauncher({ ...deps, runCliJson }),
    action: createSubagentActions({ ...deps, runCliJson }),
    cleanup: createSubagentCleanup({ ...deps, runCliJson, releaseWorker: deps.live.releaseWorker })
  })
}
export type CollaborationHandlers = { [K in CollaborationOp]: (input: unknown) => Promise<PluginRequests[K]['output']> }
const invalid = { ok: false as const, error: '请求参数无效' }
const empty = (raw: unknown) => raw === undefined || Object.keys(record(raw) ?? { invalid: true }).length === 0

export function createCollaborationHandlers(deps: Deps): CollaborationHandlers {
  async function mutation<T extends { ok: boolean }>(name: string, operation: () => T | Promise<T>): Promise<T> {
    const result = await operation()
    if (result.ok || ('removed' in result && result.removed === true) || ('applied' in result && typeof result.applied === 'number' && result.applied > 0)) fireAndForget(name + '.refresh', deps.refresh)
    return toStrictJson(result)
  }
  return {
    'agent.readDetail': async raw => {
      const input = parseAgentReadDetailInput(raw)
      return input ? deps.live.readDetail(input) : { ...invalid, id: '', source: 'empty', state: 'unknown', phaseLabel: '参数无效',
        canSend: false, sendChannel: 'none', canSteer: false, segments: [], totalToolCount: 0, totalMessageCount: 0, updatedAt: Date.now() }
    },
    'agent.sendMessage': async raw => {
      const input = parseAgentSendMessageInput(raw)
      return input ? mutation('agent.sendMessage', () => deps.live.sendMessage(input)) : invalid
    },
    'agent.focus': async raw => {
      const input = parseAgentFocusInput(raw)
      return input ? deps.live.focusAgent(input) : { ...invalid, focused: false }
    },
    'subagent.start': async raw => {
      const input = parseSubagentStart(raw)
      return input ? mutation('subagent.start', () => deps.start(input)) : { ...invalid, code: 'invalid' }
    },
    'subagent.action': async raw => {
      const input = parseSubagentAction(raw)
      return input ? mutation('subagent.action', () => deps.action(input)) : invalid
    },
    'subagent.cleanupPlan': async raw => {
      const input = parseCleanupPlan(raw)
      return input ? deps.cleanup.planCleanup(input.worktreeId) : invalid
    },
    'subagent.cleanupExecute': async raw => {
      const input = parseCleanupExecute(raw)
      return input ? mutation('subagent.cleanupExecute', () => deps.cleanup.executeCleanup(input.worktreeId, input.planDigest, input.deleteMergedBranch)) : invalid
    },
    'worktree.tree': async raw => {
      if (!empty(raw)) return { ...invalid, tree: [], adoptCandidates: [] }
      try {
        const rows = await loadWorktreePs(deps.run)
        const facts = deps.getFacts()
        return toStrictJson({ ok: true, tree: buildWorktreeTree(rows, facts, deps.roles.read().roles), adoptCandidates: findAdoptCandidates(rows, facts) })
      } catch (error) { return { ok: false, tree: [], adoptCandidates: [], error: String(error) } }
    },
    'worktree.adopt': async raw => {
      const input = parseAdopt(raw)
      return input ? mutation('worktree.adopt', () => adoptWorktrees(input, deps.run, deps.getFacts)) : { ok: false, applied: 0, failed: [] }
    },
    'roles.update': async raw => {
      const input = parseRolesUpdate(raw)
      return input ? mutation('roles.update', () => deps.roles.updateRoles(input)) : { ...invalid, code: 'invalid' }
    },
    'roles.reset': async raw => empty(raw) ? mutation('roles.reset', deps.roles.resetRoles) : { ...invalid, code: 'invalid' }
  }
}
export function registerCollaborationHandlers(orca: OrcaWorkerApi, disposables: Disposable[], handlers: CollaborationHandlers): void {
  disposables.push(
    orca.panels.handle('agent.readDetail', handlers['agent.readDetail']),
    orca.panels.handle('agent.sendMessage', handlers['agent.sendMessage']),
    orca.panels.handle('agent.focus', handlers['agent.focus']),
    orca.panels.handle('subagent.start', handlers['subagent.start']),
    orca.panels.handle('subagent.action', handlers['subagent.action']),
    orca.panels.handle('subagent.cleanupPlan', handlers['subagent.cleanupPlan']),
    orca.panels.handle('subagent.cleanupExecute', handlers['subagent.cleanupExecute']),
    orca.panels.handle('worktree.tree', handlers['worktree.tree']),
    orca.panels.handle('worktree.adopt', handlers['worktree.adopt']),
    orca.panels.handle('roles.update', handlers['roles.update']),
    orca.panels.handle('roles.reset', handlers['roles.reset'])
  )
}
