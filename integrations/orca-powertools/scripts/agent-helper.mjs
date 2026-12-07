#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { createRolesStore } from '../src/agent-roles-store.ts'
import { bounded, record } from '../src/agent-roles.ts'
import { parseSubagentStart, isBodyText, isDispatchId } from '../src/orchestration-input.ts'
import { loadOrchestrationFacts } from '../src/orchestration-facts.ts'
import { canonicalFsPath, createOrcaCliRunner } from '../src/review-cli.ts'
import { buildRereviewSpec } from '../src/review-agents.ts'
import { captureWorkspaceSnapshot, diffWorkspaceSnapshots } from '../src/review-readonly-guard.ts'
import { buildInlineBrief, buildSubagentSpec, createSubagentLauncher, launchArgs, resolveAgentLaunch } from '../src/subagent-launch.ts'
import { createSubagentCleanup } from '../src/subagent-cleanup.ts'
import { adoptWorktrees, buildWorktreeTree, findAdoptCandidates, findWorktree, loadWorktreePs } from '../src/worktree-lineage.ts'

const say = value => process.stdout.write(JSON.stringify(value, null, 2) + '\n')
function fail(code, error, status = 1) {
  say({ ok: false, code, error })
  process.exitCode = status
}
function required(value, flag) {
  if (!value?.trim()) throw new Error('缺少选项 --' + flag)
  return value
}
const launchFields = ['worktree', 'name', 'display-name', 'base-branch', 'alias', 'agent', 'model', 'effort', 'caller-session', 'reason']
const commandOptions = {
  roles: ['file'], profile: ['file', 'role', 'workspace', ...launchFields],
  spec: ['file', 'role', 'task', 'task-file', 'workspace', 'branch', 'focus', 'token', 'reason'],
  'inline-brief': ['file', 'role', 'task', 'task-file'],
  start: ['file', 'role', 'task', 'task-file', 'workspace', 'workspace-id', ...launchFields, 'force-parallel', 'allow-premium', 'dry-run'],
  'record-dispatch': ['file', 'role', 'dispatch', 'session', 'workspace', 'worktree', 'agent', 'model'],
  tree: ['file'], adopt: ['file', 'child', 'parent', 'apply'], 'cleanup-check': ['file', 'worktree'],
  rereview: ['round', 'token', 'note'], snapshot: ['dir', 'out'], compare: ['dir', 'baseline']
}
function usage() {
  process.stdout.write('用法：node scripts/agent-helper.mjs <' + Object.keys(commandOptions).join('|') + '> [--role <id>] [--help]\n')
}
function taskText(values, optional = false) {
  if (values.task !== undefined && values['task-file'] !== undefined) throw new Error('--task 和 --task-file 只能选一个')
  const task = values['task-file'] !== undefined ? readFileSync(values['task-file'], 'utf8') : values.task
  if (task === undefined && optional) return ''
  if (!isBodyText(task)) throw new Error('任务文本无效或超过 60000 字符')
  return task
}
function cleanWorkspace(value) { return path.resolve(value || process.cwd()) }
function launchInput(values, roleId, task) {
  const selector = values.worktree
  const worktree = ['current', 'new-child', 'new-top-level'].includes(selector) ? selector : selector ? { worktreeId: selector.replace(/^id:/, '') } : undefined
  return parseSubagentStart(Object.fromEntries(Object.entries({ roleId, task, worktree, name: values.name,
    displayName: values['display-name'], baseBranch: values['base-branch'], aliasName: values.alias, agent: values.agent, model: values.model,
    effort: values.effort, callerSessionId: values['caller-session'], reason: values.reason, forceParallel: values['force-parallel'],
    allowPremium: values['allow-premium'], dryRun: values['dry-run'] }).filter(([, value]) => value !== undefined)))
}
function rolesOrFail(store) {
  const snap = store.read()
  if (snap.error) throw Object.assign(new Error(snap.error), { code: snap.code })
  return snap
}
async function runCommand(sub, values) {
  if (sub === 'rereview') {
    const round = Number(values.round ?? 2)
    if (!Number.isSafeInteger(round) || round < 2) throw new Error('轮次必须为大于等于 2 的整数')
    process.stdout.write(buildRereviewSpec(round, required(values.token, 'token'), values.note ?? '') + '\n')
    return
  }
  if (sub === 'snapshot' || sub === 'compare') {
    const after = await captureWorkspaceSnapshot(cleanWorkspace(values.dir))
    if (!after) return fail('snapshot_unavailable', '无法生成工作区 Git 快照')
    if (sub === 'snapshot') {
      if (values.out) writeFileSync(path.resolve(values.out), JSON.stringify(after, null, 2) + '\n', 'utf8')
      else say(after)
      return
    }
    const before = record(JSON.parse(readFileSync(required(values.baseline, 'baseline'), 'utf8')))
    const entries = record(before?.entries)
    if (!entries || !Object.values(entries).every(entry => typeof entry === 'string') ||
        typeof before.capturedAt !== 'number' || !Number.isFinite(before.capturedAt) || typeof before.repoRoot !== 'string' ||
        ['headRef', 'headOid', 'indexTree'].some(key => before[key] !== undefined && typeof before[key] !== 'string')) throw new Error('基线快照格式无效')
    const changedFiles = diffWorkspaceSnapshots(before, after)
    say({ ok: changedFiles.length === 0, changedFiles })
    process.exitCode = changedFiles.length ? 2 : 0
    return
  }
  const store = createRolesStore(values.file ? path.resolve(values.file) : undefined)
  const snapshot = rolesOrFail(store)
  if (sub === 'roles') return say({ ok: true, ...snapshot })
  const run = createOrcaCliRunner()
  const getFacts = () => loadOrchestrationFacts(undefined, snapshot.roles)
  if (['tree', 'adopt', 'cleanup-check'].includes(sub)) {
    const facts = getFacts()
    if (!facts.available) return fail('orch_probe_unavailable', facts.error || '无法读取编排数据库', 3)
    const rows = await loadWorktreePs(run)
    if (sub === 'tree') return say({ ok: true, tree: buildWorktreeTree(rows, facts, snapshot.roles), adoptCandidates: findAdoptCandidates(rows, facts) })
    if (sub === 'adopt') {
      const child = findWorktree(rows, required(values.child, 'child'))
      const parent = findWorktree(rows, required(values.parent, 'parent'))
      if (!child || !parent) throw new Error('工作树选择器未唯一匹配')
      const candidate = findAdoptCandidates(rows, facts).some(row => row.childWorktreeId === child.worktreeId && row.parentWorktreeId === parent.worktreeId)
      if (!candidate) return fail('adopt_blocked', '未核实存量父子关系', 2)
      if (!values.apply) return say({ ok: true, cliArgs: ['worktree', 'set', '--worktree', 'id:' + child.worktreeId, '--parent-worktree', 'id:' + parent.worktreeId] })
      const res = await adoptWorktrees({ pairs: [{ childWorktreeId: child.worktreeId, parentWorktreeId: parent.worktreeId }] }, run, getFacts)
      say(res)
      process.exitCode = res.ok ? 0 : 2
      return
    }
    const target = findWorktree(rows, required(values.worktree, 'worktree'))
    if (!target) throw new Error('工作树选择器未唯一匹配')
    const cleanup = createSubagentCleanup({ runCliJson: run, getFacts, releaseWorker: async () => ({ ok: false }) })
    const res = await cleanup.planCleanup(target.worktreeId)
    say(res)
    process.exitCode = res.ok && res.plan?.canClean ? 0 : 2
    return
  }
  const roleId = required(values.role, 'role')
  const role = Object.hasOwn(snapshot.roles, roleId) ? snapshot.roles[roleId] : undefined
  if (!role) throw new Error('未找到角色 ' + roleId)
  if (sub === 'inline-brief') return process.stdout.write(buildInlineBrief(role, taskText(values, true)) + '\n')
  if (sub === 'spec') return process.stdout.write(buildSubagentSpec(role, taskText(values),
    { workspacePath: cleanWorkspace(values.workspace), branch: values.branch, focus: values.focus, token: values.token, reason: values.reason }) + '\n')
  const workspace = cleanWorkspace(values.workspace)
  const input = launchInput(values, roleId, sub === 'start' ? taskText(values) : '角色预览')
  if (!input) throw new Error('启动参数无效')
  const profile = resolveAgentLaunch(role, snapshot.aliases, input)
  if (sub === 'profile') return say({ ok: true, filePath: snapshot.filePath, roleId, profile: { ...role, ...profile },
    cliArgs: launchArgs(profile, input, role), recentDispatch: store.readRecent(canonicalFsPath(workspace), roleId) ?? null })
  if (sub === 'record-dispatch') {
    const dispatchId = required(values.dispatch, 'dispatch')
    if (!isDispatchId(dispatchId)) throw new Error('派发标识无效')
    const res = store.recordRecentDispatch(canonicalFsPath(workspace), roleId, { dispatchId, agent: profile.agent, model: profile.model, updatedAt: Date.now(),
      ...(values.session ? { sessionId: values.session } : {}), ...(values.worktree ? { worktreeId: values.worktree.replace(/^id:/, '') } : {}) })
    say(res)
    process.exitCode = res.ok ? 0 : 1
    return
  }
  if (values['workspace-id'] !== undefined && !bounded(values['workspace-id'], 2048, 1)) throw new Error('工作区标识无效')
  const getWorkspace = async () => {
    const rows = values['workspace-id'] ? [] : await loadWorktreePs(run).catch(() => [])
    const row = rows.find(row => canonicalFsPath(row.path) === canonicalFsPath(workspace))
    return { workspaceId: values['workspace-id'] || row?.worktreeId, path: workspace, branch: row?.branch || '', displayName: row?.displayName || path.basename(workspace) }
  }
  if (input.worktree && typeof input.worktree === 'object' && /^(name|branch|path|identity):/.test(input.worktree.worktreeId) && !input.dryRun) {
    const row = findWorktree(await loadWorktreePs(run), input.worktree.worktreeId)
    if (!row) throw new Error('工作树选择器未唯一匹配')
    input.worktree.worktreeId = row.worktreeId
  }
  const start = createSubagentLauncher({ roles: store, runCliJson: run, getFacts, getWorkspace })
  const result = await start(input)
  say(result)
  process.exitCode = result.ok ? 0 : ['orch_caller_unknown', 'orch_probe_unavailable'].includes(result.code) ? 3 :
    ['invalid', 'force_reason_required', 'unsupported_version', 'unavailable'].includes(result.code) ? 1 : 2
}
async function main() {
  const [sub, ...args] = process.argv.slice(2)
  if (!sub || sub === '--help' || sub === '-h') { usage(); return }
  if (!Object.hasOwn(commandOptions, sub)) throw new Error('未知子命令 ' + sub)
  if (args.includes('--help')) { process.stdout.write(sub + ' ' + commandOptions[sub].map(key => '[--' + key + ']').join(' ') + '\n'); return }
  const flags = new Set(['apply', 'dry-run', 'force-parallel', 'allow-premium', 'json'])
  const options = Object.fromEntries([...new Set([...commandOptions[sub], 'json'])].map(key => [key, { type: flags.has(key) ? 'boolean' : 'string' }]))
  const { values } = parseArgs({ args, options })
  await runCommand(sub, values)
}
main().catch(error => fail(error?.code || 'invalid', error instanceof Error ? error.message : String(error)))
