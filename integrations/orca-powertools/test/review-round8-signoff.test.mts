import { BUILTIN_ROLES } from '../src/agent-roles.ts'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { DEFAULT_SETTINGS, type ReviewRunRecord } from '../src/protocol.ts'
import { createReviewManager } from '../src/review-manager.ts'

test('round 8 regressions: same-process direct timeout blocks duplicate, authoritative inbox wins over draft/pending mail', async () => {
  const wsDir = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-r8-'))
  try {
    const baseRun: ReviewRunRecord = {
      id: 'r8-seed',
      createdAt: 1,
      updatedAt: 1,
      workspaceId: 'repo1::' + wsDir,
      workspaceKind: 'worktree',
      workspacePath: wsDir,
      branch: 'main',
      scope: 'diff',
      scopeLabel: 'Diff',
      focusNote: '',
      round: 1,
      maxRounds: 2,
      status: 'completed',
      verdict: 'NEEDS_CHANGES',
      summary: 'Round 1',
      model: BUILTIN_ROLES['diff-review'].model,
      effort: 'high',
      findings: [],
      source: 'manual'
    }

    // 1. Same-process runtime_timeout WITHOUT requestId reconciles host & refuses blind second agent send
    const directStore = new Map<string, unknown>([['reviewsHistoryV1', [{ ...baseRun, id: 'r8-direct', reviewSessionId: 'ses-r8' }]]])
    let directSends = 0
    let directVisibleOnHost = false
    const directMgr = createReviewManager({
      orchDeps: { env: {}, sessionDbPath: '', orchestrationDbPath: '' },
      storage: { async get(k) { return directStore.get(k) ?? null }, async set(k, v) { directStore.set(k, v) } },
      getHostAgents: async () => [],
      getWorkspaceContext: async () => ({
        workspaceId: 'repo1::' + wsDir, workspaceKind: 'worktree', displayName: 'r8', branch: 'main', path: wsDir
      }),
      focusTerminalHost: async () => true,
      openFileHost: async () => true,
      onRunUpdated: () => {},
      log: () => {},
      mockMode: false,
      runCliJson: async (args) => {
        if (args[1] === 'read') {
          const tok = (directStore.get('reviewsHistoryV1') as ReviewRunRecord[])[0].pendingRereview?.roundToken || ''
          return { ok: true, result: { entries: directVisibleOnHost ? [{ kind: 'message', role: 'user', text: tok }] : [] } }
        }
        directSends += 1
        return { ok: false, error: { code: 'runtime_timeout', message: 'accepted by host but reply timed out' } }
      }
    })
    const firstTimeout = await directMgr.rereview('r8-direct')
    assert.equal(firstTimeout.ok, false)
    assert.equal(directSends, 1)
    assert.equal(firstTimeout.run?.pendingRereview?.hadUnknownAttempt, true)

    const secondBlocked = await directMgr.rereview('r8-direct')
    assert.equal(secondBlocked.ok, false)
    assert.equal(directSends, 1)
    assert.ok(secondBlocked.run?.pendingRereview)

    directVisibleOnHost = true
    const recoveredVisible = await directMgr.rereview('r8-direct')
    assert.equal(recoveredVisible.ok, true)
    assert.equal(recoveredVisible.run?.round, 2)
    assert.equal(directSends, 1)

    // 2. Early authoritative worker_done mail overrides intermediate progress, draft PASS, and token-only transcript
    const tok = '[ORCA_PT_R2_R8TOK]'
    const finalBody =
      `${tok}\nVERDICT: NEEDS_CHANGES\n` +
      '<!-- ORCA_REVIEW_JSON {"verdict":"NEEDS_CHANGES","summary":"Final inbox report","findings":[{"severity":"P1","title":"Open issue","impact":"Visible"}]} -->'
    const promptMsg = { role: 'user', blocks: [{ type: 'text', text: tok }] }
    const transcriptVariants = [
      [promptMsg, { role: 'assistant', blocks: [{ type: 'text', text: 'Still checking the last scenario.' }] }],
      [promptMsg, { role: 'assistant', blocks: [{ type: 'text', text: 'VERDICT: PASS' }] }],
      [{ role: 'assistant', blocks: [{ type: 'text', text: `${tok}\nVERDICT: PASS` }] }]
    ]
    for (let idx = 0; idx < transcriptVariants.length; idx += 1) {
      const store = new Map<string, unknown>([[
        'reviewsHistoryV1',
        [{ ...baseRun, id: `r8-early-${idx}`, round: 2, roundToken: tok, status: 'running', verdict: 'PENDING', dispatchId: 'd-early-v' }]
      ]])
      let workerReads = 0
      const mgr = createReviewManager({
        orchDeps: { env: {}, sessionDbPath: '', orchestrationDbPath: '' },
        storage: { async get(k) { return store.get(k) ?? null }, async set(k, v) { store.set(k, v) } },
        getHostAgents: async () => [],
        getWorkspaceContext: async () => ({
          workspaceId: 'repo1::' + wsDir, workspaceKind: 'worktree', displayName: 'r8', branch: 'main', path: wsDir
        }),
        focusTerminalHost: async () => true, openFileHost: async () => true, onRunUpdated: () => {}, log: () => {}, mockMode: false,
        runCliJson: async (args) => {
          if (args[1] === 'worker-read') {
            workerReads += 1
            return { ok: true, result: { status: { worker: 'working' }, transcript: { limited: false, messages: transcriptVariants[idx] } } }
          }
          return {
            ok: true,
            result: {
              messages: [{ id: 'final-inline', type: 'worker_done', body: finalBody, payload: { dispatchId: 'd-early-v', outcome: 'succeeded' } }]
            }
          }
        }
      })
      const p1 = await mgr.pollReview(`r8-early-${idx}`)
      assert.equal(p1.run?.status, 'completed')
      assert.equal(p1.run?.verdict, 'NEEDS_CHANGES')
      assert.equal(p1.run?.findings.length, 1)
      assert.deepEqual(p1.run?.seenInboxIds, ['final-inline'])
      const p2 = await mgr.pollReview(`r8-early-${idx}`)
      assert.equal(p2.run?.verdict, 'NEEDS_CHANGES')
      assert.equal(workerReads, 1)
    }

    // 3. Token-only pending attachment does NOT settle prematurely or shadow an earlier authoritative PASS mail
    const partialPath = path.join(wsDir, 'r8-token-only.md')
    writeFileSync(partialPath, `${tok}\nReport pending\n`, 'utf8')
    const attStore = new Map<string, unknown>([[
      'reviewsHistoryV1',
      [{ ...baseRun, id: 'r8-att-order', round: 2, roundToken: tok, status: 'running', verdict: 'PENDING', dispatchId: 'd-att-order' }]
    ]])
    const attMgr = createReviewManager({
      orchDeps: { env: {}, sessionDbPath: '', orchestrationDbPath: '' },
      storage: { async get(k) { return attStore.get(k) ?? null }, async set(k, v) { attStore.set(k, v) } },
      getHostAgents: async () => [],
      getWorkspaceContext: async () => ({
        workspaceId: 'repo1::' + wsDir, workspaceKind: 'worktree', displayName: 'r8', branch: 'main', path: wsDir
      }),
      focusTerminalHost: async () => true, openFileHost: async () => true, onRunUpdated: () => {}, log: () => {}, mockMode: false,
      runCliJson: async (args) => {
        if (args[1] === 'worker-read') return { ok: true, result: { status: { worker: 'working' }, transcript: { limited: false, messages: [] } } }
        return {
          ok: true,
          result: {
            messages: [
              { id: 'ready-mail', type: 'worker_done', body: `${tok}\nVERDICT: PASS`, payload: { dispatchId: 'd-att-order', outcome: 'succeeded' } },
              { id: 'empty-report', type: 'worker_done', body: `${tok} pending`, payload: { dispatchId: 'd-att-order', outcome: 'succeeded', reportPath: partialPath } }
            ]
          }
        }
      }
    })
    const settled = await attMgr.pollReview('r8-att-order')
    assert.equal(settled.run?.status, 'completed')
    assert.equal(settled.run?.verdict, 'PASS')
    assert.deepEqual(settled.run?.seenInboxIds, ['ready-mail'])
  } finally {
    rmSync(wsDir, { recursive: true, force: true })
  }
})

test('round 9 regressions: pending/incomplete verdicts stay running and valid inbox wins over cursor failure', async () => {
  const wsDir = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-r9-'))
  try {
    const tok = '[ORCA_PT_R2_R9TOK]'
    const seedRun: ReviewRunRecord = {
      id: 'r9-seed', createdAt: 1, updatedAt: 1,
      workspaceId: 'repo1::' + wsDir, workspaceKind: 'worktree', workspacePath: wsDir,
      branch: 'main', scope: 'diff', scopeLabel: 'Diff', focusNote: '',
      round: 2, maxRounds: 2, roundToken: tok, status: 'running', verdict: 'PENDING',
      summary: 'Running', model: BUILTIN_ROLES['diff-review'].model, effort: 'high',
      findings: [], source: 'manual', dispatchId: 'd-r9'
    }
    const pendingVerdictPath = path.join(wsDir, 'r9-verdict-pending.md')
    const mentionJsonPath = path.join(wsDir, 'r9-mention-json.md')
    const unclosedJsonPath = path.join(wsDir, 'r9-unclosed-json.md')
    writeFileSync(pendingVerdictPath, `${tok}\nVERDICT: pending\n`, 'utf8')
    writeFileSync(mentionJsonPath, `${tok}\nReport pending: ORCA_REVIEW_JSON will follow\n`, 'utf8')
    writeFileSync(unclosedJsonPath, `${tok}\n<!-- ORCA_REVIEW_JSON {"verdict":"PASS"`, 'utf8')

    // 1. VERDICT: pending attachment must not shadow earlier PASS; incomplete ORCA_REVIEW_JSON stays running
    const mkStore = (id: string) => new Map<string, unknown>([['reviewsHistoryV1', [{ ...seedRun, id }]]])
    const runMgr = (id: string, messages: Array<Record<string, unknown>>) => {
      const store = mkStore(id)
      return createReviewManager({
        orchDeps: { env: {}, sessionDbPath: '', orchestrationDbPath: '' },
        storage: { async get(k) { return store.get(k) ?? null }, async set(k, v) { store.set(k, v) } },
        getHostAgents: async () => [],
        getWorkspaceContext: async () => ({
          workspaceId: 'repo1::' + wsDir, workspaceKind: 'worktree', displayName: 'r9', branch: 'main', path: wsDir
        }),
        focusTerminalHost: async () => true, openFileHost: async () => true, onRunUpdated: () => {}, log: () => {}, mockMode: false,
        runCliJson: async (args) => {
          if (args[1] === 'worker-read') return { ok: true, result: { status: { worker: 'working' }, transcript: { limited: false, messages: [] } } }
          return { ok: true, result: { messages } }
        }
      })
    }

    const rPending = await runMgr('r9-pv', [
      { id: 'pass-first', type: 'worker_done', body: `${tok}\nVERDICT: PASS`, payload: { dispatchId: 'd-r9', outcome: 'succeeded' } },
      { id: 'pending-v', type: 'worker_done', body: 'waiting', payload: { dispatchId: 'd-r9', outcome: 'succeeded', reportPath: pendingVerdictPath } }
    ]).pollReview('r9-pv')
    assert.deepEqual([rPending.run?.status, rPending.run?.verdict, rPending.run?.seenInboxIds], ['completed', 'PASS', ['pass-first']])

    for (const [id, p] of [['r9-mention', mentionJsonPath], ['r9-unclosed', unclosedJsonPath]] as const) {
      const res = await runMgr(id, [
        { id: 'placeholder', type: 'worker_done', body: 'waiting', payload: { dispatchId: 'd-r9', outcome: 'succeeded', reportPath: p } }
      ]).pollReview(id)
      assert.deepEqual([res.run?.status, res.run?.verdict, res.run?.seenInboxIds], ['running', 'PENDING', undefined])
    }

    // 2. Cursor missing queries inbox first and settles PASS; without authoritative mail it still fails and clears stale path
    let inboxReads = 0
    const cursorWinStore = mkStore('r9-cursor-win')
    const cursorWinMgr = createReviewManager({
      orchDeps: { env: {}, sessionDbPath: '', orchestrationDbPath: '' },
      storage: { async get(k) { return cursorWinStore.get(k) ?? null }, async set(k, v) { cursorWinStore.set(k, v) } },
      getHostAgents: async () => [],
      getWorkspaceContext: async () => ({
        workspaceId: 'repo1::' + wsDir, workspaceKind: 'worktree', displayName: 'r9', branch: 'main', path: wsDir
      }),
      focusTerminalHost: async () => true, openFileHost: async () => true, onRunUpdated: () => {}, log: () => {}, mockMode: false,
      runCliJson: async (args) => {
        if (args[1] === 'worker-read') return { ok: true, result: { status: { worker: 'working' }, transcript: { limited: true, messages: [] } } }
        inboxReads += 1
        return { ok: true, result: { messages: [{ id: 'inbox-pass', type: 'worker_done', body: `${tok}\nVERDICT: PASS`, payload: { dispatchId: 'd-r9', outcome: 'succeeded' } }] } }
      }
    })
    const won = await cursorWinMgr.pollReview('r9-cursor-win')
    assert.deepEqual([won.ok, won.run?.status, won.run?.verdict, won.run?.seenInboxIds, inboxReads], [true, 'completed', 'PASS', ['inbox-pass'], 1])

    const cursorFailStore = new Map<string, unknown>([['reviewsHistoryV1', [{ ...seedRun, id: 'r9-cursor-fail', rawReportPath: pendingVerdictPath }]]])
    const cursorFailMgr = createReviewManager({
      orchDeps: { env: {}, sessionDbPath: '', orchestrationDbPath: '' },
      storage: { async get(k) { return cursorFailStore.get(k) ?? null }, async set(k, v) { cursorFailStore.set(k, v) } },
      getHostAgents: async () => [],
      getWorkspaceContext: async () => ({
        workspaceId: 'repo1::' + wsDir, workspaceKind: 'worktree', displayName: 'r9', branch: 'main', path: wsDir
      }),
      focusTerminalHost: async () => true, openFileHost: async () => true, onRunUpdated: () => {}, log: () => {}, mockMode: false,
      runCliJson: async (args) =>
        args[1] === 'worker-read'
          ? { ok: true, result: { status: { worker: 'working' }, transcript: { limited: true, messages: [] } } }
          : { ok: true, result: { messages: [] } }
    })
    const lost = await cursorFailMgr.pollReview('r9-cursor-fail')
    assert.deepEqual([lost.ok, lost.run?.status, lost.run?.verdict, lost.run?.rawReportPath], [false, 'failed', 'ERROR', undefined])
  } finally {
    rmSync(wsDir, { recursive: true, force: true })
  }
})
