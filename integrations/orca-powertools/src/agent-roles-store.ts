import { randomUUID } from 'node:crypto'
import { closeSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { BUILTIN_ROLES, BUILTIN_ALIASES, DEFAULT_COST_GUARD, parseRolesFile, record, type RecentDispatch, type RolesFile } from './agent-roles.ts'
import type { RolesResult, RolesSnapshot, RolesUpdateInput } from './protocol.ts'

export function resolveRolesPath(): string {
  return path.resolve(process.env.ORCA_POWERTOOLS_ROLES_PATH?.trim() || path.join(os.homedir(), '.config', 'orca-powertools', 'agent-roles.json'))
}
export function defaultRolesSnapshot(): RolesSnapshot {
  return structuredClone({ schemaVersion: 2, filePath: '', revision: 1, updatedAt: 0, roles: BUILTIN_ROLES, aliases: BUILTIN_ALIASES, costGuard: DEFAULT_COST_GUARD })
}
function defaultFile(revision = 1): RolesFile {
  const result = parseRolesFile({ schemaVersion: 2, revision, updatedAt: Date.now(), roles: {}, aliases: {} })
  if (!result.ok) throw new Error(result.error)
  return result.value
}
function errorCode(error: unknown): unknown { return error instanceof Error && 'code' in error ? error.code : undefined }
function readLock(file: string): Record<string, unknown> | undefined {
  try { return record(JSON.parse(readFileSync(file, 'utf8'))) } catch { return undefined }
}
function removeLock(file: string, token: unknown): void {
  const aside = file + '.' + randomUUID() + '.stale'
  try { renameSync(file, aside) } catch (error) { if (errorCode(error) === 'ENOENT') return; throw error }
  try {
    if (readLock(aside)?.token !== token) {
      try { linkSync(aside, file) } catch (error) { if (errorCode(error) !== 'EEXIST') throw error }
    }
  } finally { unlinkSync(aside) }
}
function reclaimStaleLock(file: string): void {
  const info = statSync(file)
  if (Date.now() - info.mtimeMs < 30_000) return
  const lock = readLock(file)
  if (typeof lock?.pid === 'number' && Number.isSafeInteger(lock.pid) && lock.pid > 0) {
    try { process.kill(lock.pid, 0); return } catch (error) { if (errorCode(error) !== 'ESRCH') return }
  }
  removeLock(file, lock?.token)
}
function locked<T>(file: string, fn: (check: () => void) => T): T {
  mkdirSync(path.dirname(file), { recursive: true })
  const lockPath = file + '.lock'
  const token = randomUUID()
  const deadline = Date.now() + 2000
  const wait = new Int32Array(new SharedArrayBuffer(4))
  for (;;) {
    let fd: number
    try { fd = openSync(lockPath, 'wx', 0o600) } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error
      try { reclaimStaleLock(lockPath) } catch (cause) { if (errorCode(cause) !== 'ENOENT') throw cause }
      if (Date.now() >= deadline) throw new Error('角色配置正在被另一进程写入')
      Atomics.wait(wait, 0, 0, 20)
      continue
    }
    try { writeFileSync(fd, JSON.stringify({ token, pid: process.pid, at: Date.now() })) } finally { closeSync(fd) }
    break
  }
  const check = () => { if (readLock(lockPath)?.token !== token) throw new Error('角色配置锁已失效') }
  try { return fn(check) } finally {
    if (readLock(lockPath)?.token === token) removeLock(lockPath, token)
  }
}
function writeAtomic(file: string, value: RolesFile, check: () => void): void {
  const tmp = file + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
    for (let attempt = 0; ; attempt += 1) {
      check()
      try { renameSync(tmp, file); break } catch (error) {
        if (attempt === 4 || !['EPERM', 'EBUSY', 'EACCES'].includes(String(errorCode(error)))) throw error
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 + attempt * 5)
      }
    }
  } finally {
    try { unlinkSync(tmp) } catch (error) { if (errorCode(error) !== 'ENOENT') throw error }
  }
}
function readFile(file: string) {
  try { return parseRolesFile(readFileSync(file, 'utf8')) } catch (error) {
    return { ok: false, code: errorCode(error) === 'ENOENT' ? 'missing' : 'unavailable', error: String(error) } as const
  }
}
export function createRolesStore(filePath = resolveRolesPath()) {
  let cache: { stamp: string; value: RolesFile; snapshot: RolesSnapshot } | undefined
  function snapshot(value: RolesFile): RolesSnapshot {
    const roles = Object.fromEntries(Object.entries(value.roles).map(([id, role]) => {
      const premium = value.costGuard.premiumAgents.includes(role.agent)
      const blocked = premium && !role.premiumAck && !value.costGuard.premiumFreeModes.includes(role.mode)
      return [id, { ...role, builtin: ['frontend', 'backend', 'plan-review', 'diff-review'].includes(id), costTier: premium ? 'premium' : 'standard', ...(blocked ? { blockers: ['premium_ack_required'] } : {}) }]
    })) satisfies RolesSnapshot['roles']
    const { revision, updatedAt, aliases, costGuard } = value
    return { schemaVersion: 2, filePath, revision, updatedAt, roles, aliases, costGuard }
  }
  function load(): { value: RolesFile; snapshot: RolesSnapshot } {
    try {
      let result
      try {
        const stat = statSync(filePath)
        const stamp = [stat.ino, stat.mtimeMs, stat.size].join(':')
        if (cache?.stamp === stamp) return cache
        result = readFile(filePath)
        if (result.ok) {
          cache = { stamp, value: result.value, snapshot: snapshot(result.value) }
          return cache
        }
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') throw error
        result = readFile(filePath)
      }
      if (!result.ok && result.code === 'missing') {
        result = locked(filePath, check => {
          const current = readFile(filePath)
          if (current.ok || current.code !== 'missing') return current
          const value = defaultFile()
          writeAtomic(filePath, value, check)
          return { ok: true, value } as const
        })
      }
      if (result.ok) return { value: result.value, snapshot: snapshot(result.value) }
      const value = defaultFile()
      return { value, snapshot: { ...snapshot(value), revision: 0, updatedAt: 0, error: result.error, code: result.code } }
    } catch (error) {
      const value = defaultFile()
      return { value, snapshot: { ...snapshot(value), revision: 0, updatedAt: 0, code: 'unavailable', error: String(error) } }
    }
  }
  function mutate(fn: (current: ReturnType<typeof readFile>, check: () => void) => RolesResult): RolesResult {
    try { return locked(filePath, check => fn(readFile(filePath), check)) } catch (error) {
      return { ok: false, code: 'unavailable', error: String(error) }
    }
  }
  function save(value: RolesFile, check: () => void): RolesResult {
    writeAtomic(filePath, value, check)
    cache = undefined
    return { ok: true, roles: snapshot(value) }
  }
  return {
    read: (): RolesSnapshot => structuredClone(load().snapshot),
    readRecent: (scope: string, roleId: string): RecentDispatch | undefined => {
      const row = load().value.recentDispatches[scope]?.[roleId]
      return row ? { ...row } : undefined
    },
    updateRoles: ({ revision, roles, aliases, costGuard }: RolesUpdateInput): RolesResult => mutate((current, check) => {
      if (!current.ok) return current
      if (current.value.revision !== revision) return { ok: false, code: 'revision_conflict', error: '角色配置已更新', roles: snapshot(current.value) }
      const parsed = parseRolesFile({ ...current.value, roles: roles ?? current.value.roles, aliases: aliases ?? current.value.aliases, costGuard: costGuard ?? current.value.costGuard, revision: revision + 1, updatedAt: Date.now() })
      return parsed.ok ? save(parsed.value, check) : parsed
    }),
    resetRoles: (): RolesResult => mutate((current, check) => save(defaultFile(current.ok ? current.value.revision + 1 : 1), check)),
    recordRecentDispatch: (scope: string, roleId: string, item: RecentDispatch): RolesResult => mutate((current, check) => {
      if (!current.ok) return current
      if (!Object.hasOwn(current.value.roles, roleId)) return { ok: false, code: 'invalid', error: '角色不存在' }
      const recent = current.value.recentDispatches
      recent[scope] = { ...recent[scope], [roleId]: item }
      const kept = Object.entries(recent).sort((a, b) => Math.max(...Object.values(b[1]).map(row => row.updatedAt)) - Math.max(...Object.values(a[1]).map(row => row.updatedAt))).slice(0, 20)
      const parsed = parseRolesFile({ ...current.value, recentDispatches: Object.fromEntries(kept), revision: current.value.revision + 1, updatedAt: Date.now() })
      return parsed.ok ? save(parsed.value, check) : parsed
    })
  }
}
