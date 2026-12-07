import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readlinkSync } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import type { WorkspaceSnapshot } from './protocol.ts'

const execFileAsync = promisify(execFile)
const MAX_HASH_BYTES = 2 * 1024 * 1024

function readonlyGitEnv(): NodeJS.ProcessEnv {
  return { ...process.env, GIT_OPTIONAL_LOCKS: '0' }
}

async function execReadonlyGit(dir: string, gitArgs: string[], timeout: number): Promise<string> {
  const res = await execFileAsync('git', ['--no-optional-locks', '-C', dir, ...gitArgs], {
    timeout,
    windowsHide: true,
    env: readonlyGitEnv()
  })
  return res.stdout.trim()
}

export type SnapshotCaptureResult =
  | { status: 'ok'; snapshot: WorkspaceSnapshot }
  | { status: 'not_applicable'; reason: string }
  | { status: 'unavailable'; reason: string }

function hashFileEntry(repoRoot: string, relPath: string, statusCode: string): string {
  const fullPath = path.join(repoRoot, relPath)
  try {
    const st = lstatSync(fullPath)
    if (st.isSymbolicLink()) return `${statusCode}:link:${readlinkSync(fullPath)}`
    if (st.isDirectory()) return `${statusCode}:dir`
    if (!st.isFile()) return `${statusCode}:other`
    if (st.size > MAX_HASH_BYTES) return `${statusCode}:meta:${st.size}:${Math.trunc(st.mtimeMs)}`
    const digest = createHash('sha256').update(readFileSync(fullPath)).digest('hex')
    return `${statusCode}:${digest}`
  } catch {
    return `${statusCode}:DELETED`
  }
}

function parsePorcelainZ(buf: Buffer): Array<{ statusCode: string; relPath: string }> {
  const tokens = buf.toString('utf8').split('\0')
  const items: Array<{ statusCode: string; relPath: string }> = []
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i]
    if (!entry || entry.length < 4) continue
    const statusCode = entry.slice(0, 2)
    const relPath = entry.slice(3).replace(/\\/g, '/')
    if (relPath) items.push({ statusCode, relPath })
    const x = statusCode[0]
    const y = statusCode[1]
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') i += 1
  }
  return items
}

export async function captureWorkspaceSnapshotDetailed(workspacePath: string): Promise<SnapshotCaptureResult> {
  const cleanDir = String(workspacePath || '').trim()
  if (!cleanDir || !existsSync(cleanDir)) {
    return { status: 'unavailable', reason: '工作区目录不存在，无法核验只读状态' }
  }
  let repoRoot = ''
  try {
    repoRoot = await execReadonlyGit(cleanDir, ['rev-parse', '--show-toplevel'], 5000)
  } catch (err) {
    const stderr = String((err as { stderr?: string } | undefined)?.stderr || '')
    if (/not a git repository/i.test(stderr)) {
      return { status: 'not_applicable', reason: '非 Git 仓库目录，未执行文件变更比对' }
    }
    return { status: 'unavailable', reason: '读取 Git 工作区根目录失败，只读核验未确认' }
  }
  if (!repoRoot) {
    return { status: 'not_applicable', reason: '非 Git 仓库目录，未执行文件变更比对' }
  }

  try {
    const [headRef, headOid, stageRes, status] = await Promise.all([
      execReadonlyGit(repoRoot, ['symbolic-ref', '-q', 'HEAD'], 4000).catch(() => 'DETACHED'),
      execReadonlyGit(repoRoot, ['rev-parse', '--verify', '-q', 'HEAD'], 4000).catch(() => 'UNBORN'),
      execFileAsync('git', ['--no-optional-locks', '-C', repoRoot, 'ls-files', '--stage', '-z'], {
        timeout: 6000,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
        encoding: 'buffer',
        env: readonlyGitEnv()
      }),
      execFileAsync('git', ['--no-optional-locks', '-C', repoRoot, 'status', '--porcelain=v1', '-z', '--untracked-files=all'], {
        timeout: 8000,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
        encoding: 'buffer',
        env: readonlyGitEnv()
      })
    ])
    const indexTree = createHash('sha256').update(stageRes.stdout).digest('hex')
    const entries: Record<string, string> = {}
    for (const item of parsePorcelainZ(status.stdout)) {
      entries[item.relPath] = hashFileEntry(repoRoot, item.relPath, item.statusCode)
    }
    return { status: 'ok', snapshot: { capturedAt: Date.now(), repoRoot, headRef, headOid, indexTree, entries } }
  } catch {
    return { status: 'unavailable', reason: '读取 Git 变更状态失败或超时，只读核验未确认' }
  }
}

export async function captureWorkspaceSnapshot(workspacePath: string): Promise<WorkspaceSnapshot | null> {
  const res = await captureWorkspaceSnapshotDetailed(workspacePath)
  return res.status === 'ok' ? res.snapshot : null
}

export function hasCompleteGitBaselineFingerprints(snap: WorkspaceSnapshot | undefined): boolean {
  return Boolean(
    snap &&
    typeof snap.headRef === 'string' &&
    snap.headRef.length > 0 &&
    typeof snap.headOid === 'string' &&
    snap.headOid.length > 0 &&
    typeof snap.indexTree === 'string' &&
    snap.indexTree.length > 0
  )
}

export function diffWorkspaceSnapshots(before: WorkspaceSnapshot, after: WorkspaceSnapshot): string[] {
  const changed: string[] = []
  const normRoot = (p: string | undefined) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  if (normRoot(before.repoRoot) !== normRoot(after.repoRoot)) changed.push('.git/REPO_ROOT')
  if (before.headRef !== undefined && after.headRef !== undefined && before.headRef !== after.headRef) changed.push('.git/HEAD_REF')
  if (before.headOid !== undefined && after.headOid !== undefined && before.headOid !== after.headOid) changed.push('.git/HEAD')
  if (before.indexTree !== undefined && after.indexTree !== undefined && before.indexTree !== after.indexTree) changed.push('.git/INDEX')
  const allKeys = new Set<string>([...Object.keys(before.entries || {}), ...Object.keys(after.entries || {})])
  for (const key of allKeys) {
    if ((before.entries?.[key] ?? null) !== (after.entries?.[key] ?? null)) changed.push(key)
  }
  return changed.sort()
}

export function applyReadonlyViolationIfDirty(
  nextRun: {
    status: string
    verdict: string
    summary: string
    errorMessage?: string
    readonlyViolatedFiles?: string[]
    readonlyCheckStatus?: 'verified' | 'violated' | 'not_applicable' | 'unavailable'
    readonlyCheckReason?: string
    updatedAt: number
  },
  before: WorkspaceSnapshot | undefined,
  after: WorkspaceSnapshot | null,
  captureMeta?: {
    beforeStatus?: 'ok' | 'not_applicable' | 'unavailable'
    beforeReason?: string
    afterStatus?: 'ok' | 'not_applicable' | 'unavailable'
    afterReason?: string
  }
): void {
  if (nextRun.status !== 'completed') return
  if (captureMeta?.beforeStatus === 'not_applicable' || captureMeta?.afterStatus === 'not_applicable') {
    nextRun.readonlyCheckStatus = 'not_applicable'
    nextRun.readonlyCheckReason = captureMeta.beforeReason || captureMeta.afterReason || '非 Git 目录，未执行工作区快照比对'
    return
  }
  if (!before || !after || captureMeta?.beforeStatus === 'unavailable' || captureMeta?.afterStatus === 'unavailable') {
    nextRun.readonlyCheckStatus = 'unavailable'
    nextRun.readonlyCheckReason = captureMeta?.beforeReason || captureMeta?.afterReason || '前后快照不完整，只读合规尚未核验'
    return
  }
  const changed = diffWorkspaceSnapshots(before, after)
  if (changed.length === 0) {
    if (!hasCompleteGitBaselineFingerprints(before) || !hasCompleteGitBaselineFingerprints(after)) {
      nextRun.readonlyCheckStatus = 'unavailable'
      nextRun.readonlyCheckReason = '历史基线或当前快照缺少 Git 引用与索引指纹，只读合规尚未核验'
      return
    }
    nextRun.readonlyCheckStatus = 'verified'
    nextRun.readonlyCheckReason = '已核验工作区零改动'
    return
  }
  const preview = changed.slice(0, 6).join(', ')
  const suffix = changed.length > 6 ? ` 等 ${changed.length} 个文件` : ''
  const msg = `只读审查违规：审查期间工作区发生未授权改动（${preview}${suffix}），本轮裁决已作废`
  nextRun.status = 'failed'
  nextRun.verdict = 'ERROR'
  nextRun.readonlyViolatedFiles = changed
  nextRun.readonlyCheckStatus = 'violated'
  nextRun.readonlyCheckReason = msg
  nextRun.errorMessage = msg
  nextRun.summary = msg
  nextRun.updatedAt = Date.now()
}

export function checkRereviewEligibility(
  run: {
    round: number
    maxRounds: number
    status: string
    verdict: string
    readonlyViolatedFiles?: string[]
    findings: Array<{ severity: string; resolved?: boolean }>
  },
  opts?: { explicit?: boolean }
): string | null {
  if (run.readonlyViolatedFiles && run.readonlyViolatedFiles.length > 0) {
    return '本轮审查因违反只读约束已作废，请核对工作区改动后另行处理'
  }
  if (opts?.explicit) return null
  if (run.status === 'completed' && run.verdict === 'PASS' && run.findings.every((f) => f.severity === 'P2' || f.resolved === true)) {
    return '当前审查已 PASS 且无未解决 P0/P1，无需同线程复审'
  }
  if (run.round >= run.maxRounds) {
    return `同线程复审已达上限（${run.maxRounds} 轮），请将双方依据并排交由用户裁决`
  }
  return null
}
