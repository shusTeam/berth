import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { toSubagentTask, type OrchestrationFacts } from './orchestration-facts.ts'
import type { CleanupPlan } from './protocol.ts'
import { findAdoptCandidates, findWorktree, loadWorktreePs, type RunCliJson } from './worktree-lineage.ts'

const execute = promisify(execFile)
const runGit = async (dir: string, args: string[]): Promise<string> => (await execute('git', args, {
  cwd: dir, timeout: 5000, windowsHide: true, maxBuffer: 8 * 1024 * 1024
})).stdout
interface CleanupDeps {
  runCliJson: RunCliJson
  getFacts: () => OrchestrationFacts
  releaseWorker: (dispatchId: string) => Promise<{ ok: boolean; error?: string }>
  git?: typeof runGit
  now?: () => number
}
export function createSubagentCleanup(deps: CleanupDeps) {
  const pending = new Map<string, { plan: CleanupPlan; stateFingerprint: string }>()
  const executing = new Set<string>()
  const git = deps.git ?? runGit
  const now = deps.now ?? Date.now
  async function sample(worktreeId: string, includeNonce = false): Promise<{ plan: CleanupPlan; stateFingerprint: string }> {
    const rows = await loadWorktreePs(deps.runCliJson, { fresh: true })
    const row = findWorktree(rows, worktreeId)
    if (!row || row.workspaceKind !== 'git' || (row.hostId && row.hostId !== 'local')) throw new Error('未找到 Git 工作树')
    const facts = deps.getFacts()
    const tasks = [...facts.byDispatchId.values()].filter(fact => fact.worktreeId === row.worktreeId).map(toSubagentTask)
    const blockers: string[] = []
    if (!facts.available) blockers.push('orchestration_unavailable')
    if (row.isMainWorktree) blockers.push('main_worktree')
    if (row.isPinned) blockers.push('pinned')
    if (row.isActive) blockers.push('active')
    if (row.liveTerminalCount > 0 || row.unverifiableTerminalCount > 0) blockers.push('live_terminals')
    if (row.childWorktreeIds.length || rows.some(child => child.parentWorktreeId === row.worktreeId) ||
        findAdoptCandidates(rows, facts).some(child => child.parentWorktreeId === row.worktreeId)) blockers.push('child_worktrees')
    if (tasks.some(task => task.state !== 'done' && task.state !== 'failed')) blockers.push('unsettled_dispatch')
    const porcelain = await git(row.path, ['status', '--porcelain=v2', '--branch', '--untracked-files=all', '-z'])
    const records = porcelain.split('\0')
    const head = records.find(line => line.startsWith('# branch.oid '))?.slice(13)
    if (!head || !/^[a-f0-9]{40,64}$/.test(head)) blockers.push('head_unavailable')
    const modifiedCount = records.filter(line => /^(?:[12u?!] )/.test(line)).length
    if (modifiedCount) blockers.push('dirty_worktree')
    const aheadCount = Number(records.find(line => line.startsWith('# branch.ab '))?.match(/ \+(\d+) -\d+$/)?.[1] ?? 0)
    const warnings: string[] = []
    if (aheadCount) warnings.push('ahead_of_upstream')
    const baseBranch = tasks.find(task => task.baseBranch)?.baseBranch || rows.find(parent => parent.worktreeId === row.parentWorktreeId)?.branch ||
      rows.find(parent => parent.repoId === row.repoId && parent.isMainWorktree)?.branch
    const branch = row.branch.replace(/^refs\/heads\//, '')
    let canDeleteMergedBranch = false
    let unmergedCommits: string[] = []
    let baseOid = ''
    if (baseBranch && baseBranch !== row.branch && !baseBranch.startsWith('-')) {
      try {
        baseOid = (await git(row.path, ['rev-parse', '--verify', '--end-of-options', baseBranch + '^{commit}'])).trim()
        if (!/^[a-f0-9]{40,64}$/.test(baseOid)) throw new Error('基线提交无效')
        const range = baseOid + '..HEAD'
        const unmerged = Number((await git(row.path, ['rev-list', '--count', range])).trim())
        const merged = (await git(row.path, ['branch', '--format=%(refname:short)', '--merged', baseOid])).split(/\r?\n/)
        if (unmerged > 0) {
          warnings.push('unmerged_commits')
          unmergedCommits = (await git(row.path, ['log', '-5', '--format=%h %s', range])).trim().split(/\r?\n/).filter(Boolean)
        }
        canDeleteMergedBranch = Boolean(branch && merged.includes(branch) && Number.isSafeInteger(unmerged) && unmerged === 0)
      } catch { warnings.push('base_branch_unavailable') }
    }
    const stateFingerprint = createHash('sha256').update(JSON.stringify([row.worktreeId, head, porcelain, aheadCount, baseOid])).digest('hex')
    const digest = includeNonce ? createHash('sha256').update(JSON.stringify([stateFingerprint, randomUUID()])).digest('hex') : stateFingerprint
    return {
      stateFingerprint,
      plan: { worktreeId: row.worktreeId, branch, path: row.path, digest, expiresAt: now() + 90_000, canClean: blockers.length === 0,
        blockers, warnings, aheadCount, unmergedCommits, canDeleteMergedBranch, modifiedCount }
    }
  }
  async function planCleanup(worktreeId: string) {
    try {
      const entry = await sample(worktreeId, true)
      for (const [id, prior] of pending) if (prior.plan.expiresAt <= now()) pending.delete(id)
      pending.set(entry.plan.worktreeId, entry)
      return { ok: true, plan: entry.plan }
    } catch (error) { return { ok: false, error: String(error) } }
  }
  async function executeCleanup(worktreeId: string, digest: string, deleteMergedBranch = false) {
    const prior = pending.get(worktreeId)
    if (!prior || prior.plan.expiresAt <= now() || prior.plan.digest !== digest || !prior.plan.canClean || executing.has(worktreeId)) return { ok: false, error: '清理计划无效或已过期' }
    executing.add(worktreeId)
    pending.delete(worktreeId)
    let removed = false
    try {
      const current = await sample(worktreeId)
      if (!current.plan.canClean || current.stateFingerprint !== prior.stateFingerprint || prior.plan.expiresAt <= now()) throw new Error('工作树状态已变化，请重新检查')
      if (deleteMergedBranch && !current.plan.canDeleteMergedBranch) throw new Error('分支尚未核实已合并')
      const facts = deps.getFacts()
      if (!facts.available) throw new Error('无法核实派发状态')
      const related = [...facts.byDispatchId.values()].filter(fact => fact.worktreeId === worktreeId)
      for (const fact of related) {
        if (fact.uiState !== 'done') throw new Error('仍有未结派发')
        if (!fact.terminalHandle && !fact.sessionId) continue
        const res = await deps.releaseWorker(fact.dispatchId)
        if (!res.ok) throw new Error(res.error || '终端释放失败')
      }
      const last = await sample(worktreeId)
      if (!last.plan.canClean || last.stateFingerprint !== prior.stateFingerprint || prior.plan.expiresAt <= now() || (deleteMergedBranch && !last.plan.canDeleteMergedBranch)) throw new Error('清理前工作树状态已变化，请重新检查')
      const rows = deleteMergedBranch ? await loadWorktreePs(deps.runCliJson) : []
      const target = rows.find(row => row.worktreeId === worktreeId)
      const main = rows.find(row => row.isMainWorktree && target?.repoId && target.repoId === row.repoId && row.worktreeId !== worktreeId)
      if (deleteMergedBranch && !main) throw new Error('无法确认用于删除分支的主工作树')
      const receipt = await deps.runCliJson(['worktree', 'rm', '--environment', 'local', '--worktree', 'id:' + worktreeId, '--json'])
      if (receipt.ok !== true) throw new Error('Orca 未确认工作树清理')
      removed = true
      if (main) await git(main.path, ['branch', '-d', '--', last.plan.branch])
      return { ok: true, removed }
    } catch (error) { return { ok: false, removed, error: String(error) } }
    finally { executing.delete(worktreeId) }
  }
  return { planCleanup, executeCleanup }
}
