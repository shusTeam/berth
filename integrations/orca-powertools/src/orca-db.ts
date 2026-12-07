import { record } from './agent-roles.ts'
import { getSqliteCtor, type SqliteDb } from './session-journal.ts'

export const sessionKey = (id: string) => id.trim().replace(/^orca_session_id:/, '')
export const sessionAddress = (id: string) => 'orca_session_id:' + sessionKey(id)
export function parseRecordJson(input: unknown): Record<string, unknown> {
  if (typeof input !== 'string') return record(input) ?? {}
  try { return record(JSON.parse(input)) ?? {} } catch { return {} }
}
export function readColumns(db: SqliteDb, table: 'dispatch_contexts' | 'worker_dispatches' | 'tasks' | 'runs' | 'messages' | 'question_threads' | 'journal_items'): Set<string> {
  return new Set(db.prepare('PRAGMA table_info(' + table + ')').all().flatMap(col => typeof col.name === 'string' ? [col.name] : []))
}
export function withReadDb<T>(path: string, read: (db: SqliteDb) => T): T {
  const SQLite = getSqliteCtor()
  if (!SQLite) throw new Error('当前运行时无法读取 SQLite')
  const db = new SQLite(path, { readOnly: true })
  try { return read(db) } finally { db.close() }
}
