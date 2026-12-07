import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { DEFAULT_SETTINGS, type ReviewRunRecord } from '../src/protocol.ts'
import { createReviewManager } from '../src/review-manager.ts'

test('reviewManager resists initial storage.get faults, isolates concurrent rollbacks, and avoids duplicate rereviews', async () => {
  const wsDir = mkdtempSync(path.join(os.tmpdir(), 'orca-pt-faults-'))
  try {
    const historicalRun: ReviewRunRecord = {
      id: 'rev-historical-01',
      createdAt: 1000,
      updatedAt: 1000,
      workspaceId: 'repo1::' + wsDir,
      workspaceKind: 'worktree',
      workspacePath: wsDir,
      branch: 'main',
      scope: 'diff',
      scopeLabel: '审本次改动 Diff',
      focusNote: 'keep-me',
      round: 1,
      maxRounds: 2,
      status: 'completed',
      verdict: 'PASS',
      summary: 'historical ok',
      model: 'gpt-5.4-codex',
      effort: 'high',
      findings: [],
      source: 'manual'
    }

    // 1. Transient initial storage.get error must fail closed without overwriting existing history
    const store1 = new Map<string, unknown>([['reviewsHistoryV1', [historicalRun]]])
    let failGet = true
    let setCalls1 = 0
    const mgr1 = createReviewManager({
      orchDeps: { env: {}, sessionDbPath: '', orchestrationDbPath: '' },
      storage: {
        async get(k) {
          if (failGet) throw new Error('TRANSIENT_READ_FAIL')
          return store1.get(k) ?? null
        },
        async set(k, v) {
          setCalls1 += 1
          store1.set(k, v)
        }
      },
      getHostAgents: async () => [],
      getWorkspaceContext: async () => ({
        workspaceId: 'repo1::' + wsDir,
        workspaceKind: 'worktree',
        displayName: 'faults',
        branch: 'main',
        path: wsDir
      }),
      focusTerminalHost: async () => true,
      openFileHost: async () => true,
      onRunUpdated: () => {},
      log: () => {},
      mockMode: true
    })

    const blockedStart = await mgr1.startReview({ scope: 'diff', focusNote: 'should-abort' })
    assert.equal(blockedStart.ok, false)
    assert.match(blockedStart.error || '', /读取历史/)
    assert.equal(setCalls1, 0)
    assert.equal((store1.get('reviewsHistoryV1') as ReviewRunRecord[]).length, 1)

    failGet = false
    const recoveredStart = await mgr1.startReview({ scope: 'diff', focusNote: 'after-recover' })
    assert.equal(recoveredStart.ok, true)
    const afterList = await mgr1.listReviews()
    assert.equal(afterList.some((r) => r.id === historicalRun.id), true)
    assert.equal(afterList.some((r) => r.focusNote === 'after-recover'), true)

    // 2. Concurrent strict rollback of A must preserve B in memory and on disk
    const store2 = new Map<string, unknown>([['reviewsHistoryV1', [historicalRun]]])
    const mgr2 = createReviewManager({
      orchDeps: { env: {}, sessionDbPath: '', orchestrationDbPath: '' },
      storage: {
        async get(k) {
          return store2.get(k) ?? null
        },
        async set(k, v) {
          const arr = Array.isArray(v) ? (v as ReviewRunRecord[]) : []
          const hasA = arr.some((r) => r.focusNote === 'FAIL_A')
          const isOnlyRollbackRewrite = !hasA && arr.some((r) => r.focusNote === 'OK_B')
          if (hasA && !arr.some((r) => r.focusNote === 'OK_B')) {
            await new Promise((r) => setTimeout(r, 30))
            throw new Error('DISK_REJECT_A')
          }
          if (hasA) {
            await new Promise((r) => setTimeout(r, 5))
            store2.set(k, v)
            return
          }
          if (isOnlyRollbackRewrite) {
            store2.set(k, v)
            return
          }
          store2.set(k, v)
        }
      },
      getHostAgents: async () => [],
      getWorkspaceContext: async () => ({
        workspaceId: 'repo1::' + wsDir,
        workspaceKind: 'worktree',
        displayName: 'faults',
        branch: 'main',
        path: wsDir
      }),
      focusTerminalHost: async () => true,
      openFileHost: async () => true,
      onRunUpdated: () => {},
      log: () => {},
      mockMode: true
    })

    const pA = mgr2.startReview({ scope: 'diff', focusNote: 'FAIL_A' })
    await new Promise((r) => setTimeout(r, 5))
    const pB = mgr2.startReview({ scope: 'diff', focusNote: 'OK_B' })
    const [resA, resB] = await Promise.all([pA, pB])
    assert.equal(resA.ok, false)
    assert.equal(resB.ok, true)
    const memRuns2 = await mgr2.listReviews()
    assert.equal(memRuns2.some((r) => r.focusNote === 'OK_B'), true)
    assert.equal(memRuns2.some((r) => r.focusNote === 'FAIL_A'), false)
    const diskRuns2 = store2.get('reviewsHistoryV1') as ReviewRunRecord[]
    assert.equal(diskRuns2.some((r) => r.focusNote === 'OK_B'), true)
    assert.equal(diskRuns2.some((r) => r.focusNote === 'FAIL_A'), false)

    // 3. startReview must fail when post-launch sessionId storage.set rejects
    const store3 = new Map<string, unknown>()
    let setCount3 = 0
    const mgr3 = createReviewManager({
      orchDeps: { env: {}, sessionDbPath: '', orchestrationDbPath: '' },
      storage: {
        async get(k) {
          return store3.get(k) ?? null
        },
        async set(k, v) {
          setCount3 += 1
          if (setCount3 === 2) throw new Error('SESSION_PERSIST_FAILED')
          store3.set(k, v)
        }
      },
      getHostAgents: async () => [],
      getWorkspaceContext: async () => ({
        workspaceId: 'repo1::' + wsDir,
        workspaceKind: 'worktree',
        displayName: 'faults',
        branch: 'main',
        path: wsDir
      }),
      focusTerminalHost: async () => true,
      openFileHost: async () => true,
      onRunUpdated: () => {},
      log: () => {},
      mockMode: false,
      runCliJson: async (args) => {
        if (args[0] === 'agent' && args[1] === 'launch') {
          return {
            ok: true,
            result: {
              worktreeId: 'repo1::' + wsDir,
              outcome: { kind: 'structured', sessionId: 'ses_r1_receipt_fail' },
              prompt: { outcome: 'submitted' }
            }
          }
        }
        return { ok: true, result: { agents: [], workers: [] } }
      }
    })
    const postLaunchFail = await mgr3.startReview({ scope: 'diff', focusNote: 'session-save-fail' })
    assert.equal(postLaunchFail.ok, false)
    assert.match(postLaunchFail.error || '', /持久化失败/)
    assert.match(postLaunchFail.run?.summary || '', /持久化失败/)
    assert.equal(postLaunchFail.run?.reviewSessionId, 'ses_r1_receipt_fail')

    // 4. rereview accepted by host then final storage.set fails -> retry must NOT send a duplicate message
    const r1Seed: ReviewRunRecord = {
      id: 'rev-dup-guard',
      createdAt: 1000,
      updatedAt: 1000,
      workspaceId: 'repo1::' + wsDir,
      workspaceKind: 'worktree',
      workspacePath: wsDir,
      branch: 'main',
      scope: 'diff',
      scopeLabel: '审本次改动 Diff',
      focusNote: 'dup-check',
      round: 1,
      maxRounds: 2,
      status: 'completed',
      verdict: 'NEEDS_CHANGES',
      summary: 'need fix',
      model: 'gpt-5.4-codex',
      effort: 'high',
      reviewSessionId: 'ses_r1_dup',
      roundToken: '[ORCA_PT_R1_DUP1]',
      findings: [],
      source: 'manual'
    }
    const store4 = new Map<string, unknown>([['reviewsHistoryV1', [r1Seed]]])
    let sendCount4 = 0
    let failRound2Persist = false
    const mgr4 = createReviewManager({
      orchDeps: { env: {}, sessionDbPath: '', orchestrationDbPath: '' },
      storage: {
        async get(k) {
          return store4.get(k) ?? null
        },
        async set(k, v) {
          if (failRound2Persist) throw new Error('R2_SAVE_FAILED')
          store4.set(k, v)
        }
      },
      getHostAgents: async () => [],
      getWorkspaceContext: async () => ({
        workspaceId: 'repo1::' + wsDir,
        workspaceKind: 'worktree',
        displayName: 'faults',
        branch: 'main',
        path: wsDir
      }),
      focusTerminalHost: async () => true,
      openFileHost: async () => true,
      onRunUpdated: () => {},
      log: () => {},
      mockMode: false,
      runCliJson: async (args) => {
        if (args[0] === 'agent' && args[1] === 'read') {
          return { ok: true, result: { entries: [{ kind: 'message', role: 'assistant', text: 'round 1 body' }] } }
        }
        if (args[0] === 'agent' && args[1] === 'send') {
          sendCount4 += 1
          failRound2Persist = true
          return { ok: true, result: { status: 'accepted', receipt: { requestId: 'req_host_dup_1' } } }
        }
        return { ok: true, result: { agents: [], workers: [] } }
      }
    })
    const rrFail = await mgr4.rereview(r1Seed.id, 'verify fix')
    assert.equal(rrFail.ok, false)
    assert.equal(sendCount4, 1)
    assert.match(rrFail.error || '', /持久化失败/)
    assert.deepEqual([rrFail.run?.round, rrFail.run?.status, rrFail.run?.pendingRereview], [2, 'running', undefined])

    failRound2Persist = false
    const rrRetry = await mgr4.rereview(r1Seed.id, 'verify fix')
    assert.equal(rrRetry.ok, true)
    assert.equal(sendCount4, 1)
    assert.equal(rrRetry.run?.round, 2)
    assert.equal(rrRetry.run?.status, 'running')
    assert.equal(rrRetry.run?.pendingRereview, undefined)

    // 5. Full 25-item history concurrent rollback must keep h22,h23,h24 instead of resurrecting h25
    const full25: ReviewRunRecord[] = Array.from({ length: 25 }, (_, i) => ({
      ...historicalRun,
      id: `h${i + 1}`,
      focusNote: `h${i + 1}`,
      createdAt: 2500 - i,
      updatedAt: 2500 - i
    }))
    const storeFull = new Map<string, unknown>([['reviewsHistoryV1', full25]])
    const mgrFull = createReviewManager({
      orchDeps: { env: {}, sessionDbPath: '', orchestrationDbPath: '' },
      storage: {
        async get(k) { return storeFull.get(k) ?? null },
        async set(k, v) {
          const arr = Array.isArray(v) ? (v as ReviewRunRecord[]) : []
          const hasA = arr.some((r) => r.focusNote === 'FAIL_FULL_A')
          const hasB = arr.some((r) => r.focusNote === 'OK_FULL_B')
          if (hasA && !hasB) {
            await new Promise((r) => setTimeout(r, 30))
            throw new Error('DISK_REJECT_FULL_A')
          }
          if (hasA) await new Promise((r) => setTimeout(r, 5))
          storeFull.set(k, v)
        }
      },
      getHostAgents: async () => [],
      getWorkspaceContext: async () => ({
        workspaceId: 'repo1::' + wsDir, workspaceKind: 'worktree', displayName: 'faults', branch: 'main', path: wsDir
      }),
      focusTerminalHost: async () => true,
      openFileHost: async () => true,
      onRunUpdated: () => {},
      log: () => {},
      mockMode: true
    })
    const fullPA = mgrFull.startReview({ scope: 'diff', focusNote: 'FAIL_FULL_A' })
    await new Promise((r) => setTimeout(r, 5))
    const fullPB = mgrFull.startReview({ scope: 'diff', focusNote: 'OK_FULL_B' })
    const [fullResA, fullResB] = await Promise.all([fullPA, fullPB])
    assert.equal(fullResA.ok, false)
    assert.equal(fullResB.ok, true)
    assert.deepEqual((await mgrFull.listReviews()).slice(-3).map((r) => r.id), ['h22', 'h23', 'h24'])
    assert.deepEqual((storeFull.get('reviewsHistoryV1') as ReviewRunRecord[]).slice(-3).map((r) => r.id), ['h22', 'h23', 'h24'])

    // 6. Worker follow-up rereview accepted by host then final write fails -> restarted manager never mints d-next-2
    const workerSeed: ReviewRunRecord = {
      ...r1Seed,
      id: 'rev-worker-restart-dedup',
      reviewSessionId: undefined,
      dispatchId: 'ctx-w-orig',
      runId: 'run-w-orig',
      rawReportPath: 'C:/tmp/old-r1.md',
      roundBaselineCount: 1,
      seenInboxIds: ['inb-orig-1']
    }
    const storeRestart = new Map<string, unknown>([['reviewsHistoryV1', [workerSeed]]])
    let failAfterFollowUp = false
    const seenReqTokens: string[] = []
    let logicalDispatches = 0
    const replayCache = new Map<string, string>()
    let hostTranscriptsHaveR2 = false
    const sharedRestartCli = async (args: string[]) => {
      if (args[0] === 'orchestration' && args[1] === 'worker-list') {
        return {
          ok: true,
          result: { workers: hostTranscriptsHaveR2 ? [{ dispatchId: 'd-next-1', followUpOf: 'ctx-w-orig' }] : [] }
        }
      }
      if (args[0] === 'orchestration' && args[1] === 'worker-read') {
        const disp = args[args.indexOf('--dispatch') + 1]
        const saved = (storeRestart.get('reviewsHistoryV1') as ReviewRunRecord[])[0]
        const tok = saved.pendingRereview?.roundToken || ''
        return {
          ok: true,
          result: {
            status: { worker: hostTranscriptsHaveR2 ? 'working' : 'succeeded' },
            transcript: {
              limited: false,
              messages: hostTranscriptsHaveR2 && disp === 'd-next-1' ? [{ role: 'user', blocks: [{ type: 'text', text: tok }] }] : [{ role: 'assistant', blocks: [{ type: 'text', text: 'r1' }] }]
            }
          }
        }
      }
      if (args[0] === 'orchestration' && args[1] === 'inbox') return { ok: true, result: { messages: [] } }
      if (args[0] === 'orchestration' && args[1] === 'send') {
        const rrIdx = args.indexOf('--retry-request')
        const rrId = rrIdx >= 0 ? args[rrIdx + 1] : ''
        seenReqTokens.push(rrId)
        assert.equal(Boolean(rrId), true)
        failAfterFollowUp = true
        if (replayCache.has(rrId)) {
          return { ok: true, result: { delivery: 'followed_up', state: 'ready', dispatchId: replayCache.get(rrId)! } }
        }
        logicalDispatches += 1
        const newDisp = `d-next-${logicalDispatches}`
        replayCache.set(rrId, newDisp)
        return { ok: true, result: { delivery: 'followed_up', state: 'ready', dispatchId: newDisp } }
      }
      return { ok: true, result: { agents: [], workers: [] } }
    }
    const mgrW1 = createReviewManager({
      orchDeps: { env: {}, sessionDbPath: '', orchestrationDbPath: '' },
      storage: {
        async get(k) { return storeRestart.get(k) ?? null },
        async set(k, v) { if (failAfterFollowUp) throw new Error('FINAL_WRITE_FAIL'); storeRestart.set(k, v) }
      },
      getHostAgents: async () => [],
      getWorkspaceContext: async () => ({
        workspaceId: 'repo1::' + wsDir, workspaceKind: 'worktree', displayName: 'faults', branch: 'main', path: wsDir
      }),
      focusTerminalHost: async () => true,
      openFileHost: async () => true,
      onRunUpdated: () => {},
      log: () => {},
      mockMode: false,
      runCliJson: sharedRestartCli
    })
    const wFirstFail = await mgrW1.rereview(workerSeed.id, 'rereview')
    assert.equal(wFirstFail.ok, false)
    assert.equal(logicalDispatches, 1)

    failAfterFollowUp = false
    const diskSnapshotForRestart2 = structuredClone(storeRestart.get('reviewsHistoryV1'))
    const mgrWRestartedReplay = createReviewManager({
      orchDeps: { env: {}, sessionDbPath: '', orchestrationDbPath: '' },
      storage: { async get(k) { return storeRestart.get(k) ?? null }, async set(k, v) { storeRestart.set(k, v) } },
      getHostAgents: async () => [],
      getWorkspaceContext: async () => ({
        workspaceId: 'repo1::' + wsDir, workspaceKind: 'worktree', displayName: 'faults', branch: 'main', path: wsDir
      }),
      focusTerminalHost: async () => true,
      openFileHost: async () => true,
      onRunUpdated: () => {},
      log: () => {},
      mockMode: false,
      runCliJson: sharedRestartCli
    })
    const wRestartRes = await mgrWRestartedReplay.rereview(workerSeed.id)
    assert.equal(wRestartRes.ok, true)
    assert.equal(wRestartRes.run?.dispatchId, 'd-next-1')
    assert.equal(logicalDispatches, 1)
    assert.equal(seenReqTokens[0], seenReqTokens[1])

    // Also verify transcript probe path skips send completely when host transcript already contains roundToken
    storeRestart.set('reviewsHistoryV1', diskSnapshotForRestart2)
    hostTranscriptsHaveR2 = true
    const callsBeforeProbe = seenReqTokens.length
    const mgrWRestartedProbe = createReviewManager({
      orchDeps: { env: {}, sessionDbPath: '', orchestrationDbPath: '' },
      storage: { async get(k) { return storeRestart.get(k) ?? null }, async set(k, v) { storeRestart.set(k, v) } },
      getHostAgents: async () => [],
      getWorkspaceContext: async () => ({
        workspaceId: 'repo1::' + wsDir, workspaceKind: 'worktree', displayName: 'faults', branch: 'main', path: wsDir
      }),
      focusTerminalHost: async () => true,
      openFileHost: async () => true,
      onRunUpdated: () => {},
      log: () => {},
      mockMode: false,
      runCliJson: sharedRestartCli
    })
    const wProbeRes = await mgrWRestartedProbe.rereview(workerSeed.id)
    assert.equal(wProbeRes.ok, true)
    assert.equal(wProbeRes.run?.dispatchId, 'd-next-1')
    assert.equal(seenReqTokens.length, callsBeforeProbe)

    // 7. pollReview must scrub stale rawReportPath in activeNoReport worker & completed directAgent polls
    const pollStore = new Map<string, unknown>([
      [
        'reviewsHistoryV1',
        [
          {
            ...workerSeed,
            id: 'rev-active-worker-clean',
            round: 2,
            status: 'running',
            verdict: 'PENDING',
            roundToken: '[ORCA_PT_R2_ACT1]',
            rawReportPath: 'C:/tmp/stale-r1.md'
          },
          {
            ...r1Seed,
            id: 'rev-direct-clean',
            round: 2,
            status: 'running',
            verdict: 'PENDING',
            reviewSessionId: 'ses-direct-clean',
            roundToken: '[ORCA_PT_R2_DIR1]',
            rawReportPath: 'C:/tmp/stale-r1.md'
          }
        ]
      ]
    ])
    const pollMgr = createReviewManager({
      orchDeps: { env: {}, sessionDbPath: '', orchestrationDbPath: '' },
      storage: { async get(k) { return pollStore.get(k) ?? null }, async set(k, v) { pollStore.set(k, v) } },
      getHostAgents: async () => [],
      getWorkspaceContext: async () => ({
        workspaceId: 'repo1::' + wsDir, workspaceKind: 'worktree', displayName: 'faults', branch: 'main', path: wsDir
      }),
      focusTerminalHost: async () => true,
      openFileHost: async () => true,
      onRunUpdated: () => {},
      log: () => {},
      mockMode: false,
      runCliJson: async (args) => {
        if (args[0] === 'orchestration' && args[1] === 'worker-read') {
          return { ok: true, result: { status: { worker: 'working' }, transcript: { limited: false, messages: [] } } }
        }
        if (args[0] === 'orchestration' && args[1] === 'inbox') return { ok: true, result: { messages: [] } }
        if (args[0] === 'agent' && args[1] === 'show') {
          return { ok: true, result: { places: [{ state: 'done', orcaSessionId: 'ses-direct-clean' }] } }
        }
        if (args[0] === 'agent' && args[1] === 'read') {
          return {
            ok: true,
            result: {
              entries: [
                { kind: 'message', role: 'user', text: '[ORCA_PT_R2_DIR1] check' },
                { kind: 'message', role: 'assistant', text: '[ORCA_PT_R2_DIR1]\nVERDICT: PASS' }
              ]
            }
          }
        }
        return { ok: true, result: {} }
      }
    })
    const activeWorkerPolled = await pollMgr.pollReview('rev-active-worker-clean')
    assert.equal(activeWorkerPolled.run?.rawReportPath, undefined)
    const directPolled = await pollMgr.pollReview('rev-direct-clean')
    assert.equal(directPolled.run?.status, 'completed')
    assert.equal(directPolled.run?.rawReportPath, undefined)
    const diskAfterPolls = pollStore.get('reviewsHistoryV1') as ReviewRunRecord[]
    assert.equal(diskAfterPolls[0].rawReportPath, undefined)
    assert.equal(diskAfterPolls[1].rawReportPath, undefined)

    // 8. Round 7 boundary: restart-definitive keeps checkpoint UUID; direct-restart-hidden blocks duplicate; cursor clears rawReportPath; valid inbox settles working worker
    let stepRd = 0
    let failRd = true
    const keysRd: string[] = []
    const dispRd = new Map<string, string>()
    const storeRd = new Map<string, unknown>([['reviewsHistoryV1', [{ ...workerSeed, id: 'rev-rd' }]]])
    const cliRd = async (args: string[]) => {
      if (args[1] === 'worker-read') return { ok: true, result: { status: { worker: 'working' }, transcript: { limited: false, messages: [] } } }
      if (args[1] === 'worker-list') return { ok: true, result: { workers: [] } }
      if (args[1] === 'inbox') return { ok: true, result: { messages: [] } }
      assert.equal(args[1], 'send')
      stepRd += 1
      const k = args[args.indexOf('--retry-request') + 1]
      keysRd.push(k)
      if (stepRd === 2) return { ok: false, error: { code: 'not_permitted', message: 'TRANSIENT_RECOVERY_REFUSAL' } }
      if (!dispRd.has(k)) dispRd.set(k, `d-next-${dispRd.size + 1}`)
      return { ok: true, result: { delivery: 'follow-up', state: 'ready', dispatchId: dispRd.get(k)! } }
    }
    const mkRd = () => createReviewManager({
      orchDeps: { env: {}, sessionDbPath: '', orchestrationDbPath: '' },
      storage: { async get(k) { return storeRd.get(k) ?? null }, async set(k, v) { if (failRd && (v as ReviewRunRecord[])[0]?.round === 2) throw Error('WRITE_FAIL'); storeRd.set(k, v) } },
      getHostAgents: async () => [],
      getWorkspaceContext: async () => ({ workspaceId: 'repo1::' + wsDir, workspaceKind: 'worktree', displayName: 'faults', branch: 'main', path: wsDir }),
      focusTerminalHost: async () => true, openFileHost: async () => true, onRunUpdated: () => {}, log: () => {}, mockMode: false, runCliJson: cliRd
    })
    assert.equal((await mkRd().rereview('rev-rd')).ok, false)
    failRd = false
    const rdRefused = await mkRd().rereview('rev-rd')
    assert.equal(rdRefused.ok, false)
    assert.ok((storeRd.get('reviewsHistoryV1') as ReviewRunRecord[])[0].pendingRereview?.requestId)
    const rdDone = await mkRd().rereview('rev-rd')
    assert.equal(rdDone.ok, true)
    assert.equal(rdDone.run?.dispatchId, 'd-next-1')
    assert.equal(dispRd.size, 1)
    assert.equal(new Set(keysRd).size, 1)

    let chatSends = 0
    let chatVisible = false
    const storeChat = new Map<string, unknown>([['reviewsHistoryV1', [{ ...r1Seed, id: 'rev-dir-hidden', reviewSessionId: 'ses-hidden' }]]])
    const cliChat = async (args: string[]) => {
      if (args[1] === 'read') {
        const tok = (storeChat.get('reviewsHistoryV1') as ReviewRunRecord[])[0].pendingRereview?.roundToken || ''
        return { ok: true, result: { entries: chatVisible ? [{ kind: 'message', role: 'user', text: tok }] : [] } }
      }
      chatSends += 1
      return { ok: true, result: { status: 'accepted', receipt: { requestId: `req-h-${chatSends}` } } }
    }
    const mkChat = (rejectFinal: boolean) => createReviewManager({
      orchDeps: { env: {}, sessionDbPath: '', orchestrationDbPath: '' },
      storage: { async get(k) { return storeChat.get(k) ?? null }, async set(k, v) { if (rejectFinal && (v as ReviewRunRecord[])[0]?.round === 2) throw Error('DISK_FAIL'); storeChat.set(k, v) } },
      getHostAgents: async () => [],
      getWorkspaceContext: async () => ({ workspaceId: 'repo1::' + wsDir, workspaceKind: 'worktree', displayName: 'faults', branch: 'main', path: wsDir }),
      focusTerminalHost: async () => true, openFileHost: async () => true, onRunUpdated: () => {}, log: () => {}, mockMode: false, runCliJson: cliChat
    })
    assert.equal((await mkChat(true).rereview('rev-dir-hidden')).ok, false)
    assert.equal(chatSends, 1)
    const hiddenBlocked = await mkChat(false).rereview('rev-dir-hidden')
    assert.equal(hiddenBlocked.ok, false)
    assert.equal(chatSends, 1)
    chatVisible = true
    const hiddenResolved = await mkChat(false).rereview('rev-dir-hidden')
    assert.equal(hiddenResolved.ok, true)
    assert.equal(chatSends, 1)

    const validAtt = path.join(wsDir, 'valid-r2.md')
    writeFileSync(validAtt, '[ORCA_PT_R2_R7B]\nVERDICT: PASS\n', 'utf8')
    const storeB = new Map<string, unknown>([[
      'reviewsHistoryV1',
      [
        { ...workerSeed, id: 'rev-cur', round: 2, roundToken: '[ORCA_PT_R2_CUR]', status: 'running', verdict: 'PENDING', rawReportPath: validAtt },
        { ...workerSeed, id: 'rev-early', round: 2, roundToken: '[ORCA_PT_R2_R7B]', status: 'running', verdict: 'PENDING', dispatchId: 'd-early' }
      ]
    ]])
    const mgrB = createReviewManager({
      orchDeps: { env: {}, sessionDbPath: '', orchestrationDbPath: '' },
      storage: { async get(k) { return storeB.get(k) ?? null }, async set(k, v) { storeB.set(k, v) } },
      getHostAgents: async () => [],
      getWorkspaceContext: async () => ({ workspaceId: 'repo1::' + wsDir, workspaceKind: 'worktree', displayName: 'faults', branch: 'main', path: wsDir }),
      focusTerminalHost: async () => true, openFileHost: async () => true, onRunUpdated: () => {}, log: () => {}, mockMode: false,
      runCliJson: async (args) => {
        if (args[1] === 'worker-read') return { ok: true, result: { status: { worker: 'working' }, transcript: { limited: false, messages: [], ...(args.includes('ctx-w-orig') ? { limited: true } : {}) } } }
        return { ok: true, result: { messages: [{ id: 'done-early', type: 'worker_done', body: 'ok', payload: { dispatchId: 'd-early', outcome: 'succeeded', reportPath: validAtt } }] } }
      }
    })
    const curFail = await mgrB.pollReview('rev-cur')
    assert.equal(curFail.ok, false)
    assert.equal(curFail.run?.rawReportPath, undefined)
    const earlyDone = await mgrB.pollReview('rev-early')
    assert.equal(earlyDone.ok, true)
    assert.equal(earlyDone.run?.status, 'completed')
    assert.equal(earlyDone.run?.verdict, 'PASS')
    assert.equal((storeB.get('reviewsHistoryV1') as ReviewRunRecord[])[0].rawReportPath, undefined)
  } finally {
    rmSync(wsDir, { recursive: true, force: true })
  }
})
