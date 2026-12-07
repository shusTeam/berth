import { record } from './agent-roles.ts'
import { sessionKey } from './orca-db.ts'
import { toSubagentTask, type OrchestrationDispatchFact, type OrchestrationFacts } from './orchestration-facts.ts'
import type { AdoptCandidate, AdoptInput, AgentRoleProfile, OrchestrationSnapshot, ReviewRunRecord, WorktreeTreeNode } from './protocol.ts'

export type RunCliJson = (args: string[]) => Promise<Record<string, unknown>>
export interface WorktreePsRow extends Omit<WorktreeTreeNode, 'children'> {
  repoId?: string
  hostId?: string
  workspaceKind: 'git' | 'folder'
  sessionIds: string[]
  unverifiableTerminalCount: number
  selector?: string
}
const txt = (value: unknown) => typeof value === 'string' ? value : ''
function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}
function parseRow(value: unknown): WorktreePsRow {
  const raw = record(value)
  if (!raw || typeof raw.worktreeId !== 'string' || !raw.worktreeId || typeof raw.path !== 'string' ||
      (raw.parentWorktreeId !== null && typeof raw.parentWorktreeId !== 'string') ||
      typeof raw.isMainWorktree !== 'boolean' || typeof raw.isPinned !== 'boolean' || typeof raw.isActive !== 'boolean' ||
      !Array.isArray(raw.childWorktreeIds) || !raw.childWorktreeIds.every(item => typeof item === 'string')) throw new Error('工作树清单字段无效')
  const liveTerminalCount = count(raw.liveTerminalCount)
  if (liveTerminalCount === undefined) throw new Error('工作树终端计数无效')
  const sessionIds = Array.isArray(raw.agents) ? raw.agents.flatMap(value => {
    const agent = record(value)
    return typeof agent?.orcaSessionId === 'string' ? [sessionKey(agent.orcaSessionId)] : []
  }) : []
  return {
    worktreeId: raw.worktreeId, displayName: txt(raw.displayName) || txt(raw.branch) || raw.worktreeId,
    branch: txt(raw.branch), path: raw.path, isMainWorktree: raw.isMainWorktree, isPinned: raw.isPinned,
    isActive: raw.isActive, liveTerminalCount, workspaceStatus: txt(raw.workspaceStatus), parentWorktreeId: raw.parentWorktreeId,
    childWorktreeIds: raw.childWorktreeIds, repoId: txt(raw.repoId) || undefined, hostId: txt(raw.hostId) || undefined, workspaceKind: raw.workspaceKind === 'folder' ? 'folder' : 'git',
    sessionIds, unverifiableTerminalCount: count(raw.unverifiableTerminalCount) ?? 0, selector: txt(record(raw.address)?.worktree) || undefined
  }
}
const psCache = new WeakMap<RunCliJson, { expiresAt: number; pending?: Promise<WorktreePsRow[]>; rows?: WorktreePsRow[] }>()
export async function loadWorktreePs(runCliJson: RunCliJson, opts: { fresh?: boolean; timeoutMs?: number } = {}): Promise<WorktreePsRow[]> {
  const cached = psCache.get(runCliJson)
  if (!opts.fresh && cached?.pending) return cached.pending
  if (!opts.fresh && cached?.rows && cached.expiresAt > Date.now()) return cached.rows
  const next: { expiresAt: number; pending?: Promise<WorktreePsRow[]>; rows?: WorktreePsRow[] } = { expiresAt: 0 }
  psCache.set(runCliJson, next)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    next.pending = Promise.race([
      runCliJson(['worktree', 'ps', '--environment', 'local', '--limit', '1000', '--json']).then(value => {
        const result = record(value.result) ?? value
        if (value.ok === false || !Array.isArray(result.worktrees) || result.truncated === true) throw new Error('无法读取完整的工作树清单')
        return result.worktrees.map(parseRow)
      }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('读取工作树清单超时')), opts.timeoutMs ?? 8000) })
    ])
    next.rows = await next.pending
    next.expiresAt = Date.now() + 3000
    return next.rows
  } finally { clearTimeout(timer); next.pending = undefined }
}
export function findWorktree(rows: WorktreePsRow[], selector: string): WorktreePsRow | undefined {
  const match = rows.filter(row => selector === row.worktreeId || selector === 'id:' + row.worktreeId || selector === row.selector ||
    selector === 'name:' + row.displayName || selector === 'path:' + row.path || selector === 'branch:' + row.branch.replace(/^refs\/heads\//, '') ||
    (selector === 'active' && row.isActive))
  return match.length === 1 ? match[0] : undefined
}
function sessionWorktree(rows: WorktreePsRow[], facts: OrchestrationFacts, sessionId?: string): string | undefined {
  if (!sessionId) return
  const key = sessionKey(sessionId)
  return rows.find(row => row.sessionIds.includes(key))?.worktreeId ?? facts.bySessionId.get(key)?.worktreeId
}
function latestForTree(facts: OrchestrationFacts): Map<string, OrchestrationDispatchFact> {
  const latest = new Map<string, OrchestrationDispatchFact>()
  for (const fact of facts.byDispatchId.values()) {
    if (!fact.worktreeId) continue
    const old = latest.get(fact.worktreeId)
    if (!old || (old.roleMode !== 'implement' && fact.roleMode === 'implement') ||
        (old.roleMode === fact.roleMode && old.updatedAt < fact.updatedAt)) latest.set(fact.worktreeId, fact)
  }
  return latest
}
export function findAdoptCandidates(rows: WorktreePsRow[], facts: OrchestrationFacts): AdoptCandidate[] {
  const indexed = new Map(rows.map(row => [row.worktreeId, row]))
  const candidates: AdoptCandidate[] = []
  for (const [id, fact] of latestForTree(facts)) {
    const child = indexed.get(id)
    const parentId = sessionWorktree(rows, facts, fact.parentSessionId)
    const parent = parentId ? indexed.get(parentId) : undefined
    if (!child || !parent || (fact.worktreeMode && fact.worktreeMode !== 'new-top-level' && fact.worktreeMode !== 'new-child') ||
        child.workspaceKind !== 'git' || parent.workspaceKind !== 'git' || child.isMainWorktree || child.parentWorktreeId !== null ||
        child.worktreeId === parent.worktreeId || !child.repoId || child.repoId !== parent.repoId || child.hostId !== parent.hostId) continue
    let ancestor: WorktreePsRow | undefined = parent
    const seen = new Set([id])
    while (ancestor && !seen.has(ancestor.worktreeId)) {
      seen.add(ancestor.worktreeId)
      ancestor = ancestor.parentWorktreeId ? indexed.get(ancestor.parentWorktreeId) : undefined
    }
    if (ancestor) continue
    candidates.push({ childWorktreeId: id, childName: child.displayName, childBranch: child.branch, parentWorktreeId: parent.worktreeId,
      parentName: parent.displayName, dispatchId: fact.dispatchId, sessionId: fact.sessionId, isParentMainWorktree: parent.isMainWorktree })
  }
  return candidates
}
export function buildWorktreeTree(rows: WorktreePsRow[], facts: OrchestrationFacts, roles: Record<string, AgentRoleProfile>): WorktreeTreeNode[] {
  const latest = latestForTree(facts)
  const inferred = new Map(findAdoptCandidates(rows, facts).map(row => [row.childWorktreeId, row.parentWorktreeId]))
  const nodes = new Map(rows.map(row => {
    const { sessionIds, repoId, hostId, workspaceKind, unverifiableTerminalCount, selector, ...base } = row
    const fact = latest.get(row.worktreeId)
    const role = fact && Object.hasOwn(roles, fact.roleId) ? roles[fact.roleId] : undefined
    const node: WorktreeTreeNode = { ...base, children: [],
      ...(fact ? { roleId: fact.roleId, roleMode: fact.roleMode, roleLabel: role?.label ?? fact.roleLabel,
        roleShort: role?.short ?? fact.roleShort, agent: fact.agent, model: fact.model, effort: fact.effort, state: toSubagentTask(fact).state,
        dispatchId: fact.dispatchId, sessionId: fact.sessionId, hasOpenQuestion: fact.hasOpenQuestion } : {}),
      ...(inferred.has(row.worktreeId) ? { inferredParentWorktreeId: inferred.get(row.worktreeId) } : {})
    }
    return [row.worktreeId, node]
  }))
  const roots: WorktreeTreeNode[] = []
  for (const node of nodes.values()) {
    const parent = nodes.get(node.parentWorktreeId ?? node.inferredParentWorktreeId ?? '')
    const seen = new Set([node.worktreeId])
    let cursor = parent
    while (cursor && !seen.has(cursor.worktreeId)) {
      seen.add(cursor.worktreeId)
      cursor = nodes.get(cursor.parentWorktreeId ?? cursor.inferredParentWorktreeId ?? '')
    }
    if (parent && !cursor) parent.children.push(node)
    else roots.push(node)
  }
  function summarize(node: WorktreeTreeNode): NonNullable<WorktreeTreeNode['childStats']> {
    const stats = { working: 0, waiting: 0, done: 0, total: node.children.length }
    for (const child of node.children) {
      const inner = summarize(child)
      stats.working += inner.working + Number(child.state === 'working')
      stats.waiting += inner.waiting + Number(child.state === 'waiting')
      stats.done += inner.done + Number(child.state === 'done' || child.state === 'failed')
      stats.total += inner.total
    }
    node.childStats = stats
    return stats
  }
  roots.forEach(summarize)
  return roots
}
export interface AgentScope {
  workspaceId?: string
  workspacePath?: string
  activeSessionId?: string
  descendantSessionIds: ReadonlySet<string>
  descendantWorktreeIds: ReadonlySet<string>
}
export function collectDescendantScope(activeSessionId: string | undefined, rows: WorktreePsRow[], facts: OrchestrationFacts, workspaceId?: string, workspacePath?: string): AgentScope {
  const root = activeSessionId ? sessionKey(activeSessionId) : undefined
  const descendantSessionIds = new Set<string>()
  const descendantWorktreeIds = new Set<string>()
  const parentTree = workspaceId || sessionWorktree(rows, facts, root)
  const indexed = new Map(rows.map(row => [row.worktreeId, row]))
  function walkTree(id: string, depth: number) {
    if (depth > 4 || id === parentTree || descendantWorktreeIds.has(id)) return
    descendantWorktreeIds.add(id)
    for (const child of indexed.get(id)?.childWorktreeIds ?? []) walkTree(child, depth + 1)
  }
  function walkSession(id: string, depth: number) {
    if (depth >= 4) return
    for (const fact of facts.byParentSessionId.get(id) ?? []) {
      if (fact.worktreeId) walkTree(fact.worktreeId, depth + 1)
      if (!fact.sessionId || fact.sessionId === root || descendantSessionIds.has(fact.sessionId)) continue
      descendantSessionIds.add(fact.sessionId)
      walkSession(fact.sessionId, depth + 1)
    }
  }
  if (root) walkSession(root, 0)
  if (parentTree) for (const child of indexed.get(parentTree)?.childWorktreeIds ?? []) walkTree(child, 1)
  return { workspaceId: parentTree, workspacePath, activeSessionId: root, descendantSessionIds, descendantWorktreeIds }
}
export function enrichOrchestrationFacts(rows: WorktreePsRow[], facts: OrchestrationFacts): OrchestrationFacts {
  const byWorktree = new Map(rows.map(row => [row.worktreeId, row]))
  const enriched = (fact: OrchestrationDispatchFact) => {
    const row = fact.worktreeId ? byWorktree.get(fact.worktreeId) : undefined
    return { ...fact, worktreeLabel: row?.displayName || fact.worktreeLabel, branch: row?.branch,
      parentWorktreeId: row?.parentWorktreeId, coordinatorWorktreeId: sessionWorktree(rows, facts, fact.runCoordinatorSessionId || fact.parentSessionId) }
  }
  const byDispatchId = new Map([...facts.byDispatchId].map(([id, fact]) => [id, enriched(fact)]))
  return { ...facts, byDispatchId,
    bySessionId: new Map([...facts.bySessionId].map(([id, fact]) => [id, byDispatchId.get(fact.dispatchId) ?? fact])),
    byParentSessionId: new Map([...facts.byParentSessionId].map(([id, items]) => [id, items.map(fact => byDispatchId.get(fact.dispatchId) ?? fact)])) }
}
const trimText = (text: string | undefined, max = 320): string | undefined =>
  text && text.length > max ? text.slice(0, max - 1) + '…' : text

export function buildOrchestrationSnapshot(rows: WorktreePsRow[], facts: OrchestrationFacts, roles: Record<string, AgentRoleProfile>, reviews: ReviewRunRecord[] = []): OrchestrationSnapshot {
  const byId = new Map(rows.map(row => [row.worktreeId, row]))
  const allTasks = [...facts.byDispatchId.values()].map(fact => {
    const row = toSubagentTask(fact)
    const ws = row.worktreeId ? byId.get(row.worktreeId) : undefined
    const review = row.worktreeId ? reviews.filter(run => run.workspaceId === row.worktreeId).sort((a, b) => b.updatedAt - a.updatedAt)[0] : undefined
    return { ...row, worktreeLabel: ws?.displayName || row.worktreeLabel, branch: ws?.branch, parentWorktreeId: ws?.parentWorktreeId,
      coordinatorWorktreeId: sessionWorktree(rows, facts, row.runCoordinatorSessionId || row.parentSessionId), latestReviewId: review?.id, latestReviewVerdict: review?.verdict }
  })
  const today = new Date().setHours(0, 0, 0, 0)
  const todayClaudeImplementCount = allTasks.filter(row => row.roleMode === 'implement' && row.agent === 'claude' && row.startedAt >= today).length
  const isLive = (row: typeof allTasks[number]) => row.state === 'working' || row.state === 'waiting' || row.hasOpenQuestion
  const activeTasks = allTasks.filter(isLive)
  const endedTasks = allTasks.filter(row => !isLive(row)).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 40)
  const tasks = [...activeTasks, ...endedTasks].map(row => ({
    ...row,
    ...(row.filesModified ? { filesModified: row.filesModified.slice(0, 16) } : {}),
    ...(row.finalReport ? { finalReport: trimText(row.finalReport) } : {}),
    ...(row.progressNote ? { progressNote: trimText(row.progressNote) } : {}),
    ...(row.lastError ? { lastError: trimText(row.lastError) } : {})
  }))
  return { available: facts.available, stamp: facts.stamp, tasks, tree: buildWorktreeTree(rows, facts, roles),
    adoptCandidates: findAdoptCandidates(rows, facts), error: facts.error,
    todayClaudeImplementCount }
}
export async function adoptWorktrees(input: AdoptInput, run: RunCliJson, getFacts: () => OrchestrationFacts) {
  const failed: Array<{ childWorktreeId: string; error: string }> = []
  let applied = 0
  for (const { childWorktreeId, parentWorktreeId } of input.pairs) {
    try {
      const rows = await loadWorktreePs(run, { fresh: true })
      const candidates = findAdoptCandidates(rows, getFacts())
      if (!candidates.some(item => item.childWorktreeId === childWorktreeId && item.parentWorktreeId === parentWorktreeId)) throw new Error('工作树关系已变化或无法核实')
      const receipt = await run(['worktree', 'set', '--environment', 'local', '--worktree', 'id:' + childWorktreeId, '--parent-worktree', 'id:' + parentWorktreeId, '--json'])
      if (receipt.ok !== true) throw new Error('Orca 未确认工作树归拢')
      psCache.delete(run)
      applied += 1
    } catch (error) { failed.push({ childWorktreeId, error: String(error) }) }
  }
  return { ok: failed.length === 0, applied, failed }
}
