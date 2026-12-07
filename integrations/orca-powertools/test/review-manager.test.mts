import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { DEFAULT_SETTINGS, type ReviewRunRecord } from '../src/protocol.ts'
import { resolveSafeFileWithinRoot } from '../src/review-agents.ts'
import { createReviewManager } from '../src/review-manager.ts'

test('reviewManager enforces structured launch outcome, rereview lock, workspace isolation, and safe file open', async () => {
  const storageMap = new Map<string, unknown>()
  const openedArgs: string[][] = []
  let activeWs: {
    workspaceId: string
    workspaceKind?: 'worktree' | 'folder'
    displayName: string
    branch: string
    path: string
  } = {
    workspaceId: 'repo1::C:/ws-alpha',
    workspaceKind: 'worktree',
    displayName: 'alpha',
    branch: 'main',
    path: ''
  }

  const tmpAlpha = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-ws-a-'))
  const tmpBeta = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-ws-b-'))
  activeWs.path = tmpAlpha
  writeFileSync(path.join(tmpAlpha, 'a.ts'), 'export const a = 1\n', 'utf8')
  writeFileSync(path.join(tmpBeta, 'a.ts'), 'export const b = 2\n', 'utf8')

  let failAgentSend = true
  let failFileOpen = false
  let fileOpenErrorCode: string | null = null
  let agentSendCalls = 0
  let sendDelayMs = 0
  let launchMode:
    | 'ok'
    | 'terminal-fallback'
    | 'prompt-dropped'
    | 'legacy-top-session'
    | 'blank-session'
    | 'missing-prompt-outcome'
    | 'wrong-worktree' = 'ok'
  let sendMode:
    | 'fail-error'
    | 'ok-false-reject'
    | 'empty-result'
    | 'unknown-retry'
    | 'timeout-nothing-sent'
    | 'retry-no-id-timeout'
    | 'ok' = 'fail-error'
  let lastLaunchPrompt = ''
  const agentSendArgsList: string[][] = []
  const agentShowArgsList: string[][] = []
  const agentReadArgsList: string[][] = []
  const terminalSendArgs: string[][] = []
  const hostOpenCalls: Array<{ workspaceId: string; filePath: string }> = []

  try {
    const mgr = createReviewManager({
      orchDeps: { env: {}, sessionDbPath: '', orchestrationDbPath: '' },
      storage: {
        async get(k) {
          return storageMap.get(k) ?? null
        },
        async set(k, v) {
          storageMap.set(k, v)
        }
      },
      getHostAgents: async (workspaceId) =>
        workspaceId === 'repo1::C:/ws-alpha'
          ? [{ terminalId: 'term-main-alpha', title: 'Alpha Main Term', agent: 'claude', state: 'done', stateStartedAt: 150, sessionId: null }]
          : [],
      getWorkspaceContext: async () => activeWs,
      focusTerminalHost: async () => true,
      openFileHost: async (workspaceId, filePath) => {
        hostOpenCalls.push({ workspaceId, filePath })
        return true
      },
      resolveWorkspaceById: async (id) => {
        if (id === 'repo1::C:/ws-alpha') return { workspaceId: id, workspaceKind: 'worktree', path: tmpAlpha }
        if (id === 'repo2::C:/ws-beta') return { workspaceId: id, workspaceKind: 'worktree', path: tmpBeta }
        if (id === 'fixed-folder-id') return { workspaceId: id, workspaceKind: 'folder', path: path.join(tmpAlpha, 'moved') }
        return null
      },
      onRunUpdated: () => {},
      log: () => {},
      mockMode: true,
      runCliJson: async (args) => {
        if (args[0] === 'agent' && args[1] === 'list') {
          return {
            ok: true,
            result: {
              agents: [
                { orcaSessionId: 'main-chat-alpha', kind: 'chat', agent: 'claude', state: 'done', worktreeId: 'repo1::C:/ws-alpha', title: 'Alpha 主对话', updatedAt: 100 },
                { orcaSessionId: 'term-sess-with-id', kind: 'terminal', terminal: 'term_handle_99', agent: 'claude', state: 'done', worktreeId: 'repo1::C:/ws-alpha', title: 'Alpha 终端含ID', updatedAt: 110 },
                { orcaSessionId: 'main-chat-beta', kind: 'chat', agent: 'claude', state: 'done', worktreeId: 'repo2::C:/ws-beta', title: 'Beta 主对话', updatedAt: 200 }
              ]
            }
          }
        }
        if (args[0] === 'orchestration' && args[1] === 'worker-list') {
          return {
            ok: true,
            result: {
              workers: [{ dispatchId: 'ctx_1', taskId: 't_1', state: 'ready', liveness: 'live', projection: { outcome: 'in_progress' }, agent: 'codex', terminal: 'structworker_1', workspace: 'repo1::C:/ws-alpha' }]
            }
          }
        }
        if (args[0] === 'agent' && args[1] === 'launch') {
          if (launchMode === 'terminal-fallback') return { ok: true, result: { outcome: { kind: 'terminal' }, receipt: { detail: 'fallback pty' } } }
          if (launchMode === 'legacy-top-session') return { ok: true, result: { orcaSessionId: 'top-only', worktreeId: 'repo1::C:/ws-alpha', prompt: { outcome: 'submitted' } } }
          if (launchMode === 'blank-session') return { ok: true, result: { worktreeId: 'repo1::C:/ws-alpha', outcome: { kind: 'structured', sessionId: '   ' }, prompt: { outcome: 'submitted' } } }
          if (launchMode === 'missing-prompt-outcome') return { ok: true, result: { worktreeId: 'repo1::C:/ws-alpha', outcome: { kind: 'structured', sessionId: 's-no-prompt' } } }
          if (launchMode === 'wrong-worktree') return { ok: true, result: { worktreeId: 'repo1::C:/other-dir', outcome: { kind: 'structured', sessionId: 's-wrong-ws' }, prompt: { outcome: 'submitted' } } }
          if (launchMode === 'prompt-dropped') return { ok: true, result: { worktreeId: 'repo1::C:/ws-alpha', outcome: { kind: 'structured', sessionId: 'review-codex-dropped' }, prompt: { outcome: 'dropped' } } }
          const pIdx = args.indexOf('--prompt')
          if (pIdx >= 0 && args[pIdx + 1]) lastLaunchPrompt = args[pIdx + 1]
          return { ok: true, result: { worktreeId: 'repo1::C:/ws-alpha', outcome: { kind: 'structured', sessionId: 'review-codex-1' }, prompt: { outcome: 'submitted' } } }
        }
        if (args[0] === 'agent' && args[1] === 'read') {
          agentReadArgsList.push(args)
          return {
            ok: true,
            result: {
              entries: [
                ...(lastLaunchPrompt ? [{ kind: 'message', role: 'user', text: lastLaunchPrompt }] : []),
                {
                  kind: 'message',
                  role: 'assistant',
                  text: 'VERDICT: NEEDS_CHANGES\n<!-- ORCA_REVIEW_JSON {"verdict":"NEEDS_CHANGES","summary":"待修复","findings":[{"severity":"P1","title":"边界","impact":"问题","evidence":"a.ts:1","suggestion":"修","file":"a.ts","line":1}]} -->'
                }
              ]
            }
          }
        }
        if (args[0] === 'agent' && args[1] === 'show') {
          agentShowArgsList.push(args)
          return { ok: true, result: { places: [{ state: 'done', orcaSessionId: 'review-codex-1' }] } }
        }
        if (args[0] === 'agent' && args[1] === 'send') {
          agentSendCalls += 1
          agentSendArgsList.push(args)
          if (sendDelayMs > 0) await new Promise((r) => setTimeout(r, sendDelayMs))
          if (sendMode === 'fail-error' || failAgentSend) throw new Error('临时通信失败')
          if (sendMode === 'ok-false-reject') return { ok: false, error: { code: 'not_permitted', message: 'rejected by host' } }
          if (sendMode === 'empty-result') return { ok: true, result: {} }
          if (sendMode === 'unknown-retry') return { ok: false, error: { code: 'runtime_timeout', message: 'reply lost', data: { orchestrationRequestId: 'host-req-77' } } }
          if (sendMode === 'timeout-nothing-sent') return { ok: false, error: { code: 'runtime_timeout', message: 'Timeout: Nothing was sent', data: { orchestrationRequestId: 'host-req-77' } } }
          if (sendMode === 'retry-no-id-timeout') return { ok: false, error: { code: 'runtime_timeout', message: 'still timing out' } }
          return { ok: true, result: { status: 'accepted', receipt: { requestId: 'req-ok-1' } } }
        }
        if (args[0] === 'terminal' && args[1] === 'send') {
          terminalSendArgs.push(args)
          return { ok: true, result: { send: { accepted: true } } }
        }
        if (args[0] === 'file' && args[1] === 'open') {
          if (fileOpenErrorCode) return { ok: false, error: { code: fileOpenErrorCode, message: 'bad worktree path' } }
          if (failFileOpen) throw new Error('cli file open unavailable')
          openedArgs.push(args)
          return { ok: true }
        }
        return { ok: true, result: {} }
      }
    })

    const agents = await mgr.listLiveAgents('repo1::C:/ws-alpha')
    assert.equal(agents.some((a) => a.dispatchId === 'ctx_1' && a.state === 'working'), true)

    // Missing ws.path, ws.workspaceId, OR workspaceKind must refuse launch
    const savedWs = { ...activeWs }
    activeWs = { ...savedWs, path: '' }
    assert.equal((await mgr.startReview({ scope: 'diff', targetWorktreeId: 'unknown' })).ok, false)
    activeWs = { ...savedWs, workspaceId: '' }
    assert.equal((await mgr.startReview({ scope: 'diff' })).ok, false)
    activeWs = { ...savedWs, workspaceKind: undefined }
    assert.equal((await mgr.startReview({ scope: 'diff' })).ok, false)
    activeWs = savedWs

    for (const badMode of ['terminal-fallback', 'legacy-top-session', 'blank-session', 'missing-prompt-outcome', 'wrong-worktree', 'prompt-dropped'] as const) {
      launchMode = badMode
      const res = await mgr.startReview({ scope: 'diff' })
      assert.equal(res.ok, false, `Expected failure for launchMode=${badMode}`)
      assert.equal(res.run?.status, 'failed')
    }

    launchMode = 'ok'
    const started = await mgr.startReview({ scope: 'diff' })
    assert.equal(started.ok, true)
    const revId = started.run!.id
    const polled = await mgr.pollReview(revId)
    assert.equal(polled.run?.status, 'completed')
    const findingId = polled.run!.findings[0].id

    for (const sessionId of ['main-chat-beta', 'term-main-alpha', 'term-sess-with-id', 'closed-chat', 'review-codex-1']) {
      const result = await mgr.sendToMain({ reviewId: revId, findingIds: [findingId], sessionId })
      assert.equal(result.ok, false)
      assert.match(result.error || '', /目标主对话已关闭、不可接收或不属于该审查工作区/)
    }
    assert.deepEqual(terminalSendArgs, [])
    assert.equal(agentSendArgsList.length, 0)
    sendMode = 'ok'
    failAgentSend = false
    const singleTarget = await mgr.sendToMain({ reviewId: revId, findingIds: [findingId] })
    assert.equal(singleTarget.targetSessionId, 'main-chat-alpha')
    assert.equal(agentSendArgsList.at(-1)?.[4], 'main-chat-alpha')
    assert.match((await mgr.sendToMain({ reviewId: revId, findingIds: [] })).error || '', /勾选/)

    const importedNoSid = await mgr.importReport({
      rawText: '<!-- ORCA_REVIEW_JSON {"verdict":"NEEDS_CHANGES","summary":"x","findings":[{"severity":"P1","title":"t","impact":"i","evidence":"a.ts:1","suggestion":"s","file":"a.ts","line":1}]} -->'
    })
    assert.equal(
      (await mgr.sendToMain({ reviewId: importedNoSid.run!.id, findingIds: [importedNoSid.run!.findings[0].id], sessionId: 'main-chat-alpha' })).ok,
      true
    )

    activeWs = { workspaceId: '', workspaceKind: 'worktree', displayName: 'empty', branch: 'main', path: tmpAlpha }
    const emptyWsImp = await mgr.importReport({
      rawText: '<!-- ORCA_REVIEW_JSON {"verdict":"NEEDS_CHANGES","summary":"x","findings":[{"severity":"P1","title":"t","impact":"i","evidence":"a.ts:1","suggestion":"s","file":"a.ts","line":1}]} -->'
    })
    activeWs = savedWs
    assert.equal((await mgr.sendToMain({ reviewId: emptyWsImp.run!.id, findingIds: [emptyWsImp.run!.findings[0].id] })).ok, false)

    sendMode = 'ok-false-reject'
    failAgentSend = false
    const rejR2 = await mgr.rereview(revId)
    assert.equal(rejR2.ok, false)
    assert.equal(rejR2.run?.pendingRereview, undefined)
    assert.equal(agentSendArgsList.at(-1)?.includes('--retry-request'), false)

    // empty-result on separate run leaves unknown attempt checkpoint rather than clearing
    const emptyStarted = await mgr.startReview({ scope: 'diff' })
    const emptyPolled = await mgr.pollReview(emptyStarted.run!.id)
    assert.equal(emptyPolled.run?.status, 'completed')
    sendMode = 'empty-result'
    const emptyRes = await mgr.rereview(emptyStarted.run!.id)
    assert.equal(emptyRes.ok, false)
    assert.equal(emptyRes.run?.pendingRereview?.hadUnknownAttempt, true)

    // runtime_timeout WITH orchestrationRequestId AND "Nothing was sent" MUST preserve pendingRereview.requestId + roundToken
    sendMode = 'timeout-nothing-sent'
    const retryWait = await mgr.rereview(revId)
    assert.equal(retryWait.ok, false)
    assert.equal(retryWait.run?.pendingRereview?.requestId, 'host-req-77')
    const msgFirst = agentSendArgsList.at(-1)![5]

    sendMode = 'retry-no-id-timeout'
    const replayKeep = await mgr.rereview(revId)
    assert.equal(replayKeep.ok, false)
    assert.equal(agentSendArgsList.at(-1)?.includes('host-req-77'), true)

    sendMode = 'ok'
    sendDelayMs = 40
    const beforeCalls = agentSendCalls
    const [firstClick, secondClick] = await Promise.all([mgr.rereview(revId), mgr.rereview(revId)])
    assert.equal(agentSendCalls - beforeCalls, 1)
    assert.equal(firstClick.ok, true)
    assert.equal(secondClick.ok, false)
    assert.equal(firstClick.run?.round, 2)
    assert.equal(agentSendArgsList.at(-1)?.includes('host-req-77'), true)
    assert.equal(agentSendArgsList.at(-1)![5], msgFirst)

    assert.equal(agentShowArgsList.every((a) => a.includes('--environment') && a.includes('local')), true)
    assert.equal(agentReadArgsList.every((a) => a.includes('--environment') && a.includes('local')), true)

    // openLocation checks missing reviewId, mismatched workspaceId, moved folder path, and active CLI invalid_argument refusal
    assert.equal((await mgr.openLocation({ file: 'a.ts', line: 5, reviewId: 'missing-id' })).ok, false)
    activeWs = { workspaceId: 'fixed-folder-id', workspaceKind: 'folder', displayName: 'f', branch: 'main', path: tmpAlpha }
    assert.equal((await mgr.openLocation({ file: 'a.ts', line: 1 })).ok, false)
    activeWs = savedWs

    assert.equal((await mgr.openLocation({ file: 'a.ts', line: 5, reviewId: revId })).ok, true)
    assert.equal(openedArgs[0][2], path.join(tmpAlpha, 'a.ts'))

    // Mismatched live active context for the SAME workspaceId MUST ALSO block openLocation even when resolver matches!
    activeWs = { workspaceId: 'repo1::C:/ws-alpha', workspaceKind: 'worktree', displayName: 'alpha', branch: 'main', path: tmpBeta }
    assert.equal((await mgr.openLocation({ file: 'a.ts', line: 5, reviewId: revId })).ok, false)
    activeWs = savedWs

    fileOpenErrorCode = 'invalid_argument'
    const activeCliReject = await mgr.openLocation({ file: 'a.ts', line: 2, reviewId: revId })
    assert.equal(activeCliReject.ok, false)
    assert.equal(hostOpenCalls.length, 0)
    fileOpenErrorCode = null

    assert.equal(resolveSafeFileWithinRoot(tmpAlpha, '.').ok, false)
    failFileOpen = true
    assert.equal((await mgr.openLocation({ file: 'a.ts', line: 3, reviewId: revId })).ok, true)
    assert.deepEqual(hostOpenCalls, [{ workspaceId: 'repo1::C:/ws-alpha', filePath: 'a.ts' }])
  } finally {
    rmSync(tmpAlpha, { recursive: true, force: true })
    rmSync(tmpBeta, { recursive: true, force: true })
  }
})

test('late Round 1 storage.set and long-session truncated working-to-done polling remain race-free and consistent', async () => {
  const storageMap = new Map<string, unknown>()
  const emittedEvents: Array<{ id: string; round: number; status: string }> = []
  let round1UserText = ''
  let stateMode: 'working' | 'done' = 'working'
  let sessionState: 'working' | 'done' = 'done'
  let pauseNextPersist = false
  let releasePersist!: () => void
  let persistPausePromise = Promise.resolve()

  const mgr = createReviewManager({
    orchDeps: { env: {}, sessionDbPath: '', orchestrationDbPath: '' },
    storage: {
      async get(k) {
        return storageMap.get(k) ?? null
      },
      async set(k, v) {
        if (pauseNextPersist) {
          pauseNextPersist = false
          await persistPausePromise
        }
        storageMap.set(k, v)
      }
    },
    getHostAgents: async () => [],
    getWorkspaceContext: async () => ({ workspaceId: 'repo1::C:/ws-alpha', workspaceKind: 'worktree', displayName: 'alpha', branch: 'main', path: 'C:/ws-alpha' }),
    focusTerminalHost: async () => true,
    openFileHost: async () => true,
    onRunUpdated: (r) => emittedEvents.push({ id: r.id, round: r.round, status: r.status }),
    log: () => {},
    mockMode: true,
    runCliJson: async (args) => {
      if (args[0] === 'agent' && args[1] === 'launch') {
        round1UserText = args[args.indexOf('--prompt') + 1]
        return { ok: true, result: { worktreeId: 'repo1::C:/ws-alpha', outcome: { kind: 'structured', sessionId: 'ses-race-2' }, prompt: { outcome: 'submitted' } } }
      }
      if (args[0] === 'agent' && args[1] === 'show') {
        return { ok: true, result: { places: [{ state: sessionState, orcaSessionId: 'ses-race-2' }] } }
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        if (stateMode === 'working') {
          return {
            ok: true,
            result: {
              limited: true,
              entries: [{ kind: 'message', role: 'assistant', text: `${round1UserText} VERDICT: PASS` }]
            }
          }
        }
        return {
          ok: true,
          result: {
            entries: [
              { kind: 'message', role: 'user', text: round1UserText },
              { kind: 'message', role: 'assistant', text: 'VERDICT: NEEDS_CHANGES\n<!-- ORCA_REVIEW_JSON {"verdict":"NEEDS_CHANGES","summary":"待修","findings":[]} -->' }
            ]
          }
        }
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        round1UserText = /\[ORCA_PT_R\d+_[0-9A-F]+\]/.exec(args[5])?.[0] ?? args[5]
        return { ok: true, result: { status: 'accepted', receipt: { requestId: 'req-race-r2' } } }
      }
      return { ok: true, result: {} }
    }
  })

  stateMode = 'done'
  sessionState = 'done'
  const started = await mgr.startReview({ scope: 'diff' })
  const revId = started.run!.id

  // Pause Round 1 completion `storage.set`, advance into Round 2 running, then release delayed Round 1 write
  persistPausePromise = new Promise<void>((r) => {
    releasePersist = r
  })
  pauseNextPersist = true
  const slowPoll = mgr.pollReview(revId)
  await new Promise((r) => setTimeout(r, 10))
  const eventsBeforeR2 = emittedEvents.length

  const r2Res = await mgr.rereview(revId)
  assert.equal(r2Res.ok, true)
  assert.equal(r2Res.run?.round, 2)
  assert.equal(r2Res.run?.status, 'running')

  releasePersist()
  await slowPoll

  const persisted = storageMap.get('reviewsHistoryV1') as ReviewRunRecord[]
  assert.equal(persisted[0].round, 2)
  assert.equal(persisted[0].status, 'running')
  const staleAfterR2 = emittedEvents.slice(eventsBeforeR2).filter((e) => e.round === 1 && e.status === 'completed')
  assert.equal(staleAfterR2.length, 0)

  // Long session truncated while working -> done MUST NOT self-invalidate its own hash
  stateMode = 'working'
  sessionState = 'working'
  const workingPoll = await mgr.pollReview(revId)
  assert.equal(workingPoll.run?.status, 'running')
  assert.equal(workingPoll.run?.verdict, 'PASS')

  sessionState = 'done'
  const donePoll = await mgr.pollReview(revId)
  assert.equal(donePoll.run?.status, 'completed')
  assert.equal(donePoll.run?.verdict, 'PASS')
})

test('rereview replay preserves pre-round baseline, storage failure aborts cleanly, and concurrent init preserves history', async () => {
  // 1) Host completes Round 2 on Attempt #1 while returning runtime_timeout + orchestrationRequestId -> replay MUST resolve PASS
  let r2Attempt = 0
  let r2SentPrompt = ''
  const replayStore = new Map<string, unknown>([
    [
      'reviewsHistoryV1',
      [
        {
          id: 'rev-chat-replay',
          createdAt: 1,
          updatedAt: 1,
          workspaceId: 'repo1::C:/ws',
          workspaceKind: 'worktree',
          workspacePath: 'C:/ws',
          branch: 'main',
          scope: 'diff',
          scopeLabel: 'Diff',
          focusNote: '',
          round: 1,
          maxRounds: 2,
          status: 'completed',
          verdict: 'NEEDS_CHANGES',
          summary: 'r1',
          model: 'gpt-5.4-codex',
          effort: 'high',
          reviewSessionId: 'ses-chat-r2',
          roundToken: '[ORCA_PT_R1_AAAA1111]',
          prevAssistantHash: 'h-r1',
          lastSeenAssistantHash: 'h-r1',
          findings: [],
          source: 'manual'
        },
        {
          id: 'rev-worker-replay',
          createdAt: 1,
          updatedAt: 1,
          workspaceId: 'repo1::C:/ws',
          workspaceKind: 'worktree',
          workspacePath: 'C:/ws',
          branch: 'main',
          scope: 'diff',
          scopeLabel: 'Diff',
          focusNote: '',
          round: 1,
          maxRounds: 2,
          status: 'completed',
          verdict: 'NEEDS_CHANGES',
          summary: 'w1',
          model: 'gpt-5.4-codex',
          effort: 'high',
          dispatchId: 'ctx_w_r2',
          runId: 'run_w_r2',
          roundToken: '[ORCA_PT_R1_BBBB1111]',
          roundBaselineCount: 2,
          seenInboxIds: ['inb-w1'],
          findings: [],
          source: 'manual'
        }
      ]
    ]
  ])
  const chatMgr = createReviewManager({
    orchDeps: { env: {}, sessionDbPath: '', orchestrationDbPath: '' },
    storage: { async get(k) { return replayStore.get(k) ?? null }, async set(k, v) { replayStore.set(k, v) } },
    getHostAgents: async () => [],
    getWorkspaceContext: async () => ({ workspaceId: 'repo1::C:/ws', workspaceKind: 'worktree', displayName: 'w', branch: 'main', path: 'C:/ws' }),
    focusTerminalHost: async () => true,
    openFileHost: async () => true,
    onRunUpdated: () => {},
    log: () => {},
    mockMode: true,
    runCliJson: async (args) => {
      if (args[0] === 'agent' && args[1] === 'read') {
        return {
          ok: true,
          result: {
            limited: true,
            entries:
              r2Attempt === 0
                ? [{ kind: 'message', role: 'assistant', text: 'round 1 report' }]
                : [{ kind: 'message', role: 'assistant', text: `${/\[ORCA_PT_R2_[0-9A-F]+\]/.exec(r2SentPrompt)?.[0]} VERDICT: PASS` }]
          }
        }
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        r2SentPrompt = args[5]
        r2Attempt += 1
        if (r2Attempt === 1) return { ok: false, error: { code: 'runtime_timeout', message: 'lost', data: { orchestrationRequestId: 'req-c-1' } } }
        return { ok: true, result: { status: 'accepted', receipt: { requestId: 'req-c-1' } } }
      }
      if (args[0] === 'agent' && args[1] === 'show') {
        return { ok: true, result: { places: [{ state: 'done', orcaSessionId: 'ses-chat-r2' }] } }
      }
      return { ok: true, result: {} }
    }
  })
  assert.equal((await chatMgr.rereview('rev-chat-replay')).ok, false)
  assert.equal((await chatMgr.rereview('rev-chat-replay')).ok, true)
  const chatPolled = await chatMgr.pollReview('rev-chat-replay')
  assert.equal(chatPolled.run?.status, 'completed')
  assert.equal(chatPolled.run?.verdict, 'PASS')

  // 2) Rereview MUST fail closed and send ZERO messages if checkpoint storage.set throws
  let failSet = true
  let sendCountOnFail = 0
  const eventsOnFail: string[] = []
  const strictMgr = createReviewManager({
    orchDeps: { env: {}, sessionDbPath: '', orchestrationDbPath: '' },
    storage: {
      async get(k) { return replayStore.get(k) ?? null },
      async set(k, v) { if (failSet) throw new Error('disk full'); replayStore.set(k, v) }
    },
    getHostAgents: async () => [],
    getWorkspaceContext: async () => ({ workspaceId: 'repo1::C:/ws', workspaceKind: 'worktree', displayName: 'w', branch: 'main', path: 'C:/ws' }),
    focusTerminalHost: async () => true,
    openFileHost: async () => true,
    onRunUpdated: (r) => eventsOnFail.push(`${r.id}:${r.round}:${r.status}`),
    log: () => {},
    mockMode: true,
    runCliJson: async (args) => {
      if (args[0] === 'orchestration' && args[1] === 'send') sendCountOnFail += 1
      if (args[0] === 'orchestration' && args[1] === 'worker-read') return { ok: true, result: { transcript: { messages: [] } } }
      if (args[0] === 'orchestration' && args[1] === 'inbox') return { ok: true, result: { messages: [] } }
      return { ok: true, result: {} }
    }
  })
  const strictFail = await strictMgr.rereview('rev-worker-replay')
  assert.equal(strictFail.ok, false)
  assert.equal(sendCountOnFail, 0)
  assert.equal(eventsOnFail.length, 0)
  failSet = false

  // 3) Slow initial storage.get racing with concurrent startReview MUST preserve historical record + both new starts
  let releaseLoad!: () => void
  const loadGate = new Promise<void>((r) => { releaseLoad = r })
  const raceStore = new Map<string, unknown>([
    ['reviewsHistoryV1', [{ id: 'hist-0', createdAt: 1, updatedAt: 1, workspacePath: 'C:/ws', branch: 'main', scope: 'diff', scopeLabel: 'Diff', focusNote: '', round: 1, maxRounds: 2, status: 'completed', verdict: 'PASS', summary: 'old', model: 'gpt-5.4-codex', effort: 'high', findings: [], source: 'manual' }]]
  ])
  let firstGet = true
  const initMgr = createReviewManager({
    orchDeps: { env: {}, sessionDbPath: '', orchestrationDbPath: '' },
    storage: {
      async get(k) {
        if (firstGet) { firstGet = false; await loadGate }
        return raceStore.get(k) ?? null
      },
      async set(k, v) { raceStore.set(k, v) }
    },
    getHostAgents: async () => [],
    getWorkspaceContext: async () => ({ workspaceId: 'repo1::C:/ws', workspaceKind: 'worktree', displayName: 'w', branch: 'main', path: 'C:/ws' }),
    focusTerminalHost: async () => true,
    openFileHost: async () => true,
    onRunUpdated: () => {},
    log: () => {},
    mockMode: true
  })
  const p1 = initMgr.startReview({ scope: 'diff' })
  const p2 = initMgr.startReview({ scope: 'plan' })
  releaseLoad()
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(r1.ok, true)
  assert.equal(r2.ok, true)
  const finalDisk = raceStore.get('reviewsHistoryV1') as ReviewRunRecord[]
  assert.equal(finalDisk.some((x) => x.id === 'hist-0'), true)
  assert.equal(finalDisk.length, 3)
})
