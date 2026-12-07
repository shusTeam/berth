import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as worker from './worker.ts'

test('worker scrubs leaked native proxy credentials on boot, handles empty session.setActive, advances monotonic seq, and sets manual translate flag', async () => {
  const tmpWs = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-sec-'))
  writeFileSync(path.join(tmpWs, 'index.ts'), 'export const x = 1\n', 'utf8')
  try {
    const leakedHost = mockHost({
      settings: {
        proxyMode: 'custom',
        customProxyUrl: 'http://leakedUser:leakedPass@127.0.0.1:7890'
      },
      results: {
        'workspace.readContext': {
          workspaceId: 'repo1::' + tmpWs,
          displayName: 'Sec WS',
          branch: 'main',
          terminals: []
        },
        'agents.list': {
          agents: [
            {
              terminalId: null,
              title: '旧会话',
              agent: 'claude',
              state: 'working',
              stateStartedAt: 1000,
              sessionId: 'sess-stale-1',
              task: null
            }
          ]
        }
      }
    })

    const w = await mountWorker(worker, { host: leakedHost })
    const bootSnap = (await w.request('overview.getState')) as {
      seq?: number
      settings: { customProxyUrl: string }
      proxy: { hasCredentials: boolean; lastError?: string }
    }

    assert.equal(bootSnap.settings.customProxyUrl, 'http://127.0.0.1:7890')
    assert.equal(bootSnap.proxy.hasCredentials, false)
    assert.match(bootSnap.proxy.lastError || '', /自动擦除/)
    assert.equal(JSON.stringify(leakedHost.data().settings).includes('leakedPass'), false)
    assert.equal(leakedHost.data().secrets.customProxyAuthUrl, undefined)

    const setRes = (await w.request('session.setActive', { sessionId: 'sess-stale-1' })) as { ok?: boolean }
    assert.equal(setRes.ok, true)
    const snap1 = (await w.request('overview.getState')) as { seq?: number }
    assert.equal((snap1.seq || 0) >= (bootSnap.seq || 0), true)

    const clearRes = (await w.request('session.setActive', { sessionId: '' })) as { ok?: boolean }
    assert.equal(clearRes.ok, true)
    const snap2 = await w.request('overview.refresh')
    assert.equal((snap2.seq || 0) > (snap1.seq || 0), true)
    assert.equal(snap2.roles?.schemaVersion, 2)
    assert.ok(Array.isArray(snap2.orchestration?.tasks))
    await new Promise((r) => setTimeout(r, 45))

    // Duplicate unchanged state events should be suppressed by digest dedupe
    const postsBefore = w.posts.filter((p) => (p as { event?: string }).event === 'state.updated').length
    await w.emit('workspace.changed', {
      context: { branch: 'main', displayName: 'Sec WS', terminals: [] }
    })
    await new Promise((r) => setTimeout(r, 45))
    const postsAfter = w.posts.filter((p) => (p as { event?: string }).event === 'state.updated').length
    assert.equal(postsAfter, postsBefore)

    // Manual translate command cold-start queues pendingManualTranslate and can be consumed
    const cmdMsg = String(await w.command('powertools.translateSelection'))
    assert.match(cmdMsg, /手动试译/)
    const afterCmd = (await w.request('overview.getState')) as { pendingManualTranslate: boolean }
    assert.equal(afterCmd.pendingManualTranslate, true)

    const consumed = (await w.request('overview.consumeManualTranslateFlag')) as { ok?: boolean }
    assert.equal(consumed.ok, true)
    const afterConsume = (await w.request('overview.getState')) as { pendingManualTranslate: boolean }
    assert.equal(afterConsume.pendingManualTranslate, false)

    await w.deactivate()
  } finally {
    rmSync(tmpWs, { recursive: true, force: true })
  }
})

test('worker clears stale cross-workspace session on workspace switch and debounces rapid status bursts', async () => {
  const mod = (process.getBuiltinModule?.('node:sqlite') ?? null) as {
    DatabaseSync?: new (p: string) => { exec(sql: string): void; prepare(sql: string): { run(...a: unknown[]): void }; close(): void }
  } | null
  const DatabaseSync = mod?.DatabaseSync
  assert.ok(DatabaseSync, 'node:sqlite DatabaseSync must be available')

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-ws-sw-'))
  const wsA = path.join(tmpRoot, 'wsA')
  const wsB = path.join(tmpRoot, 'wsB')
  const dbPath = path.join(tmpRoot, 'session.db')
  const prevDbEnv = process.env.ORCA_PT_SESSION_DB_PATH
  const prevForceDeb = process.env.ORCA_PT_FORCE_STATUS_DEBOUNCE
  const prevDebMs = process.env.ORCA_PT_STATUS_DEBOUNCE_MS
  try {
    const db = new DatabaseSync(dbPath)
    db.exec(`
      CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT);
      CREATE TABLE journal_chat_state (session_id TEXT, workspace_id TEXT, epoch TEXT, last_sequence INTEGER, last_activity_at INTEGER, derived_turn_item_id TEXT);
      CREATE TABLE journal_items (session_id TEXT, sequence INTEGER, kind TEXT, lifecycle_state TEXT, turn_completed_at INTEGER, payload_json TEXT);
    `)
    db.prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)').run(
      'sess-ws-a',
      JSON.stringify({ provider: 'claude', conversationName: 'WS A 会话', location: { workspaceId: 'repoA::' + wsA } })
    )
    db.prepare('INSERT INTO journal_chat_state (session_id, workspace_id, epoch, last_sequence, last_activity_at) VALUES (?, ?, ?, ?, ?)').run(
      'sess-ws-a',
      'repoA::' + wsA,
      'e1',
      1,
      5000
    )
    db.prepare('INSERT INTO journal_items (session_id, sequence, kind, lifecycle_state, turn_completed_at, payload_json) VALUES (?, 1, ?, ?, NULL, ?)').run(
      'sess-ws-a',
      'turn',
      'running',
      '{}'
    )
    db.close()

    let currentWs = { workspaceId: 'repoA::' + wsA, displayName: 'WS A', path: wsA }
    const wsHost = mockHost({
      results: {
        'workspace.readContext': () => ({
          workspaceId: currentWs.workspaceId,
          displayName: currentWs.displayName,
          branch: 'main',
          terminals: []
        }),
        'workspace.list': () => ({
          workspaces: [
            { id: 'repoA::' + wsA, kind: 'worktree', name: 'WS A', path: wsA, branch: 'main', hostId: 'local' },
            { id: 'repoB::' + wsB, kind: 'worktree', name: 'WS B', path: wsB, branch: 'feat', hostId: 'local' }
          ],
          truncated: false
        }),
        'agents.list': { agents: [] }
      }
    })

    process.env.ORCA_PT_SESSION_DB_PATH = dbPath
    process.env.ORCA_PT_FORCE_STATUS_DEBOUNCE = '1'
    process.env.ORCA_PT_STATUS_DEBOUNCE_MS = '60'
    const w = await mountWorker(worker, { host: wsHost })

    await w.request('session.setActive', { sessionId: 'sess-ws-a' })
    const snapA = (await w.request('overview.getState')) as {
      workspace: { displayName: string }
      activeSession: { sessionId: string } | null
    }
    assert.equal(snapA.workspace.displayName, 'WS A')
    assert.equal(snapA.activeSession?.sessionId, 'sess-ws-a')

    // Switching workspace to empty WS B must clear stale sess-ws-a and NOT drag workspace back to WS A
    currentWs = { workspaceId: 'repoB::' + wsB, displayName: 'WS B', path: wsB }
    await w.emit('workspace.changed', { context: { branch: 'feat', displayName: 'WS B', terminals: [] } })
    await new Promise((r) => setTimeout(r, 40))
    const snapB = (await w.request('overview.getState')) as {
      workspace: { displayName: string }
      activeSession: { sessionId: string } | null
    }
    assert.equal(snapB.workspace.displayName, 'WS B')
    assert.equal(snapB.activeSession, null)

    // Burst of 5 agent.status.changed events coalesces cleanly via debounced timer
    const postsAtStart = w.posts.filter((p) => (p as { event?: string }).event === 'state.updated').length
    for (let i = 0; i < 5; i += 1) {
      await w.emit('agent.status.changed', {
        workspaceId: 'repoB::' + wsB,
        paneKey: 'p' + i,
        terminalId: 't' + i,
        title: 'Worker ' + i,
        state: 'working',
        receivedAt: Date.now() + i,
        sessionId: 'sess-b-' + i
      })
    }
    await new Promise((r) => setTimeout(r, 140))
    const postsAtEnd = w.posts.filter((p) => (p as { event?: string }).event === 'state.updated').length
    assert.equal(postsAtEnd - postsAtStart <= 1, true)

    await w.deactivate()
  } finally {
    if (prevDbEnv === undefined) delete process.env.ORCA_PT_SESSION_DB_PATH
    else process.env.ORCA_PT_SESSION_DB_PATH = prevDbEnv
    if (prevForceDeb === undefined) delete process.env.ORCA_PT_FORCE_STATUS_DEBOUNCE
    else process.env.ORCA_PT_FORCE_STATUS_DEBOUNCE = prevForceDeb
    if (prevDebMs === undefined) delete process.env.ORCA_PT_STATUS_DEBOUNCE_MS
    else process.env.ORCA_PT_STATUS_DEBOUNCE_MS = prevDebMs
    rmSync(tmpRoot, { recursive: true, force: true })
  }
})
